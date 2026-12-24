#!/usr/bin/env node
// D1c-2/D1c-3 opt-in proxy trial (`pnpm test:coordination-proxy [REPORT]`). Finite and isolated: one synthetic built
// controller in a temporary directory with a clean allowlisted environment, loopback relays it owns, the pinned
// SDK and the pinned `mcp-remote` 0.8.2 fixture over stdio. It never reads installed controller state, selects no
// foreign process and installs nothing. No ordinary gate runs it: the fixture is provided outside the repository at
// node_modules/.wtc-coordination-proxy. Secrets (the installation token, every coordination handle) stay in memory,
// child environments and request headers; the report and the console carry labels, counts and public reasons only.
// D1c-3 adds, on the same controller: four proxies starting concurrently on the shared token (a bounded barrier holds
// each relay's first initialize until all four arrive, and all eight initializes are forwarded within one owner
// refill interval), the real initialize limiter refusing the ninth initialize at once (a direct SDK client), bound
// reads while limited, recovery from a stale first use through a fresh proxy, a used session
// called after more than 120 s of idle time, aggregate `mcp.coordination` diagnostics and per-process memory
// (only the trial's own process, its controller and its proxies, each by verified start identity and parent).
// After the stale write, the same expired binding sends one cancellation notification through the same proxy: it must
// meet one HTTP 409 conflict, and its relay must see no resend, reinitialize or OAuth discovery until the final tally.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'dist', 'cli', 'index.js');
const reportPath = resolve(process.argv[2] ?? join(root, 'test-results', 'coordination-proxy.json'));

/** The only proxy this trial accepts: package identity and the SHA-256 of the two files the stdio entry runs. */
const PINNED_PROXY = Object.freeze({
  link: 'node_modules/.wtc-coordination-proxy', name: 'mcp-remote', version: '0.8.2',
  files: Object.freeze({
    'dist/proxy.js': '0510e052f654e0dd30f1ea1a4a1ba41fcd699fec800a5c6fcfedf2c5e77c871d',
    'dist/chunk-4F6I5JEB.js': 'a8e60af21df002509b12c6ace3c8d4873bb5628c29ce7f6db998a37d271b45d7',
  }),
});
const SDK_VERSION = '1.30.0';
/** The proxy reads the bearer from this child environment variable; argv carries only the placeholder. */
const PROXY_HEADER_ENV = 'WTC_PROXY_AUTHORIZATION';
const PROXY_FLAGS = Object.freeze(['--allow-http', '--transport', 'http-only', '--silent']);
/** The coordination first-use deadline (D1c-1), and the margin added before the late first use. */
const FIRST_USE_MS = 120_000, IDLE_MARGIN_MS = 3_000;
/** Absolute bounds: the whole trial, cleanup after it, and the quiet period that would reveal a late resend. */
const OVERALL_MS = 270_000, CLEANUP_MS = 60_000, SETTLE_MS = 3_000;
const RELAY_BODY_BYTES = 1024 * 1024, RELAY_REPLY_BYTES = 4 * 1024 * 1024, RELAY_ATTEMPTS = 200;
const TITLES = Object.freeze({
  positive: 'coordination-proxy positive control',
  stale: 'coordination-proxy stale first use',
  lost: 'coordination-proxy lost answer',
});
/**
 * D1c-3: the configured bounds the controller must report; this trial changes none of them. `trackedOwners` is
 * an observation: token mode has no account, and the installation's bucket is held outside the owner map.
 */
const EXPECTED = Object.freeze({
  limit: 64, ownerLimit: 32, firstUseSeconds: 120,
  limiter: Object.freeze({ trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 }),
});
/** The longest Retry-After an initialize refusal may carry: one full owner window. */
const MAX_RETRY_AFTER_S = EXPECTED.limiter.ownerBurst * EXPECTED.limiter.ownerRefillMs / 1000;
/** Process, connection and output bounds: proxies started, direct burst connects, checkpoints, diagnostics body. */
const MAX_PROXIES = 5, MAX_BURST = 24, MAX_CHECKPOINTS = 8, DIAGNOSTICS_BYTES = 256 * 1024, DIAGNOSTICS_SETTLE_MS = 5_000;
/** An unused session this close to its first-use deadline may be live or expired at one read. */
const EXPIRY_MARGIN_MS = 5_000;
/** D1c-3: the proxies started together, and how long the startup barrier waits for all of their first initializes. */
const STARTUP_PROXIES = Object.freeze(['stale', 'positive', 'lost', 'fourth']), BARRIER_MS = 20_000;
const CHECKPOINTS = Object.freeze(['ready', 'startup', 'limited', 'afterIdle', 'final']);
const COORDINATION_KEYS = Object.freeze(['observedAt', 'slots', 'limit', 'ownerLimit', 'largestOwnerSlots', 'legacy', 'pending', 'live', 'unused',
  'draining', 'oldestUnusedSeconds', 'firstUseSeconds', 'limiter', 'attempts']);
const LIMITER_KEYS = Object.freeze(['trackedOwners', 'maxOwners', 'ownerBurst', 'ownerRefillMs', 'globalBurst', 'globalRefillMs']);
const ATTEMPT_KEYS = Object.freeze(['admitted', 'rateRefused', 'ownerRefused', 'globalRefused']);
const COUNT_KEYS = Object.freeze(['slots', 'limit', 'ownerLimit', 'largestOwnerSlots', 'legacy', 'pending', 'live', 'unused', 'draining', 'firstUseSeconds']);
const HANDLE_PATTERN = /wcs_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[0-9a-f]{64}/;
const TOKEN_PATTERN = /wsi_[0-9a-f-]{36}_[0-9a-f]{64}/;
/** D1c-3: the cancellation's request ID. Every request of the stale session uses a numeric ID, so this one is absent. */
const SYNTHETIC_CANCEL_ID = 'coordination-proxy-absent-request';
const NOTIFICATION_REASONS = Object.freeze(['invalid_coordination_session', 'coordination_session_not_live']);
const MCP_PATH = '/mcp/operations';
/** Public operations strings are snake-case enums; any other text is reported as `other`, never quoted. */
const PUBLIC_TOKEN = /^[a-z][a-z0-9_]{0,79}$/;
const publicToken = value => typeof value === 'string' ? (PUBLIC_TOKEN.test(value) ? value : 'other') : null;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host', 'content-length']);

const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
/** Event order across relays for held initializes: forwards and answers, which rounded times cannot order strictly. */
let relayTick = 0;
const sha256 = value => createHash('sha256').update(value).digest('hex');
/** Exact secret values seen by this process, for redaction and leak scans only; never serialized. */
const sensitive = new Set();
const lines = [];
function redact(text) {
  let value = String(text);
  for (const secret of sensitive) value = value.replaceAll(secret, '[REDACTED]');
  return value.replace(new RegExp(HANDLE_PATTERN.source, 'g'), '[REDACTED]').replace(new RegExp(TOKEN_PATTERN.source, 'g'), '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}
const leaks = (text, { token = true } = {}) => HANDLE_PATTERN.test(text) || (token && TOKEN_PATTERN.test(text))
  || [...sensitive].some(secret => (token || secret.startsWith('wcs_')) && text.includes(secret));
function log(line) { const text = redact(line); lines.push(text); console.log(text); }
/** A fixed-text failure: no value of the failed comparison is ever part of the message. */
function check(condition, label) { if (!condition) throw new Error(label); return condition; }

const overall = new AbortController();
const overallTimer = setTimeout(() => overall.abort(), OVERALL_MS); overallTimer.unref();
/** Cleanup has its own absolute bound, so that it still runs after the trial's deadline aborted the trial. */
const cleanupBound = new AbortController();
/** Races a step against its own bound and an absolute deadline (the trial's, unless cleanup passes its own). */
function within(promise, ms, label, signal = overall.signal) {
  const work = Promise.resolve(promise); void work.catch(() => undefined);
  let timer, onAbort;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    onAbort = () => reject(new Error('Absolute deadline exceeded.'));
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([work, stop]).finally(() => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); });
}
async function poll(read, ms, label, signal = overall.signal) {
  const until = Date.now() + ms;
  while (Date.now() < until) { const value = await read(); if (value) return value; await within(delay(100), 1_000, label, signal); }
  throw new Error(label);
}
function bounded(limit = 64 * 1024) {
  const chunks = []; let kept = 0, total = 0;
  return {
    add(chunk) { const buffer = Buffer.from(chunk); total += buffer.length; if (kept < limit) { const part = buffer.subarray(0, limit - kept); chunks.push(part); kept += part.length; } },
    text: () => Buffer.concat(chunks).toString('utf8'), get total() { return total; },
  };
}
async function freePort() {
  const server = createNetServer(); await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  const { port } = server.address(); await new Promise(accept => server.close(accept)); return port;
}
/** A Linux process start identity, so that a reused PID is never taken for an owned process. */
async function startTicks(pid) {
  try { const raw = await readFile(`/proc/${pid}/stat`, 'utf8'); return raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
}
const exitedOwned = async (pid, identity) => (await startTicks(pid)) !== identity;
function sameProcessSync(pid, identity) {
  try { const raw = readFileSync(`/proc/${pid}/stat`, 'utf8'); return raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19] === identity; }
  catch { return false; }
}

/** Child environment: an allowlist under the trial's own home. No inherited data, state, token or proxy variable. */
function isolatedEnv(base, extra = {}) {
  const home = join(base, 'home');
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, USER: 'fixture', LOGNAME: 'fixture', SHELL: '/bin/sh', TERM: 'dumb',
    TMPDIR: join(base, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'), XDG_CACHE_HOME: join(home, '.cache'), ...extra,
  };
}

async function pinnedProxy() {
  const link = join(root, PINNED_PROXY.link);
  check(await lstat(link).catch(() => null), `The pinned proxy fixture ${PINNED_PROXY.link} is absent; provide mcp-remote 0.8.2 there.`);
  const directory = await realpath(link);
  const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  check(metadata.name === PINNED_PROXY.name && metadata.version === PINNED_PROXY.version, 'The proxy fixture is not mcp-remote 0.8.2.');
  const files = {};
  for (const [path, expected] of Object.entries(PINNED_PROXY.files)) {
    files[path] = sha256(await readFile(join(directory, path)));
    check(files[path] === expected, `The proxy fixture file ${path} does not match its pinned SHA-256.`);
  }
  return { entry: join(directory, 'dist', 'proxy.js'), report: { name: metadata.name, version: metadata.version, entry: `${PINNED_PROXY.link}/dist/proxy.js`, files, pinned: true } };
}

/**
 * The request path a relay records: never its query or fragment, and only the MCP endpoint, a well-known metadata
 * path or an OAuth endpoint by name; anything else is `other`. A discovery attempt is any request off the MCP
 * endpoint, or a GET of it without a handle (the proxy's authorization-challenge probe).
 */
function requestTarget(url) {
  const raw = typeof url === 'string' ? url : '';
  const end = raw.search(/[?#]/);
  const pathname = end === -1 ? raw : raw.slice(0, end);
  const known = pathname === MCP_PATH || /^(\/mcp\/operations)?\/\.well-known\/[a-z-]{1,40}(\/mcp\/operations)?$/.test(pathname)
    || /^\/(authorize|token|register)$/.test(pathname);
  return { path: known ? pathname : 'other', query: end !== -1, offEndpoint: pathname !== MCP_PATH };
}

/** The public shape of a reply: JSON-RPC result or error, or an HTTP envelope's category, status, reason, retry and effect. */
function outcomeOf(buffer) {
  let reply;
  try { reply = JSON.parse(buffer.toString('utf8')); } catch { return null; }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  if (reply.error && typeof reply.error === 'object' && typeof reply.error.code === 'number') {
    return { kind: 'jsonrpc-error', code: reply.error.code, category: publicToken(reply.error.data?.category), reason: publicToken(reply.error.data?.reason) };
  }
  if (Object.prototype.hasOwnProperty.call(reply, 'result')) return { kind: 'result', isError: reply.result?.isError === true };
  const envelope = reply.error && typeof reply.error === 'object' ? reply.error : reply;
  return { kind: 'http-envelope', category: publicToken(envelope.category), status: Number.isSafeInteger(envelope.status) ? envelope.status : null,
    reason: publicToken(envelope.reason ?? envelope.code), retry: publicToken(envelope.retry),
    effect: !Object.prototype.hasOwnProperty.call(envelope, 'effect') ? '[absent]' : envelope.effect === null ? null : publicToken(envelope.effect) ?? '[not-text]' };
}
function readAll(stream, limit) {
  return new Promise((accept, reject) => {
    const chunks = []; let bytes = 0;
    stream.on('data', chunk => { bytes += chunk.length; if (bytes > limit) { stream.destroy(); reject(new Error('relay_body_limit')); } else chunks.push(chunk); });
    stream.once('end', () => accept(Buffer.concat(chunks)));
    stream.once('error', reject);
  });
}

/**
 * D1c-3: holds the first POST initialize of each of `parties` relays until every one of them holds one, then
 * releases all of them in the same turn, so that they are forwarded to the controller together. Bounded: at `ms`
 * after creation, or on cancel, each held request is answered 502 by its relay and the barrier records why.
 */
function createBarrier(parties, ms) {
  const waiters = new Map();
  const state = { parties, boundMs: ms, createdAt: now(), status: 'waiting', arrivals: 0, releasedAt: null };
  const timer = setTimeout(() => fail('timeout'), ms); timer.unref();
  function fail(status) {
    if (state.status !== 'waiting') return;
    state.status = status; clearTimeout(timer);
    for (const waiter of waiters.values()) waiter.reject(new Error(`relay_barrier_${status}`));
  }
  return {
    state,
    arrive(label) {
      if (state.status !== 'waiting' || waiters.has(label)) return Promise.reject(new Error('relay_barrier_closed'));
      const waiting = new Promise((accept, reject) => { waiters.set(label, { accept, reject }); });
      state.arrivals = waiters.size;
      if (waiters.size === parties) {
        state.status = 'released'; state.releasedAt = now(); clearTimeout(timer);
        for (const waiter of waiters.values()) waiter.accept();
      }
      return waiting;
    },
    cancel: () => fail('cancelled'),
  };
}

/**
 * A bounded loopback relay in front of the controller's MCP listener, one per client so attempts are attributed
 * exactly. It records every HTTP attempt (method, JSON-RPC method, tool, synthetic title, status, public outcome)
 * and, for `Mcp-Session-Id`, only a label of the handle in issue order. `at` is when the relay forwarded the
 * request and `answeredAt` when it had read the controller's whole answer; handle issue times are forwarding times.
 * With a barrier, the relay's first POST initialize is held (`held`, `receivedAt`) until the barrier releases it.
 * Armed for one title, it forwards that thread creation, reads the whole answer and, only when it is a committed
 * success, closes the client's socket without writing a byte. Fenced, it forwards no discovery attempt: it answers
 * each with an empty 403 itself and marks it `fenced`, so a proxy can neither discover nor register for a sign-in.
 */
async function createRelay(label, upstreamPort, barrier) {
  const attempts = [], issued = new Map(), sockets = new Set();
  let armed, barrierUsed = false, fenced = false;
  const labelOf = handle => handle === undefined ? null : issued.get(sha256(handle))?.label ?? 'unknown';
  const forward = (request, body) => new Promise((accept, reject) => {
    const headers = {};
    for (const [name, value] of Object.entries(request.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
    headers.host = `127.0.0.1:${upstreamPort}`;
    if (body.length > 0) headers['content-length'] = String(body.length);
    const outbound = httpRequest({ host: '127.0.0.1', port: upstreamPort, method: request.method, path: request.url, headers, timeout: 15_000 }, upstream => {
      readAll(upstream, RELAY_REPLY_BYTES).then(buffer => accept({ status: upstream.statusCode, headers: upstream.headers, body: buffer }), reject);
    });
    outbound.once('timeout', () => outbound.destroy(new Error('relay_upstream_timeout')));
    outbound.once('error', reject);
    outbound.end(body);
  });
  const handle = async (request, response) => {
    if (attempts.length >= RELAY_ATTEMPTS) { response.writeHead(503, { 'content-length': '0' }); response.end(); return; }
    const presented = request.headers['mcp-session-id'];
    const target = requestTarget(request.url);
    const record = { seq: attempts.length + 1, at: now(), method: request.method, path: target.path, query: target.query,
      discovery: target.offEndpoint || (request.method === 'GET' && presented === undefined), rpc: null, idType: null,
      tool: null, title: null, handle: labelOf(typeof presented === 'string' ? presented : undefined), status: null, retryAfter: null, issued: null, outcome: null };
    attempts.push(record);
    if (fenced && record.discovery) { record.fenced = true; record.status = 403; response.writeHead(403, { 'content-length': '0' }); response.end(); return; }
    try {
      const body = await readAll(request, RELAY_BODY_BYTES);
      let message = null;
      try { message = body.length > 0 ? JSON.parse(body.toString('utf8')) : null; } catch { record.rpc = 'unparsed'; }
      if (Array.isArray(message)) record.rpc = 'batch';
      else if (message && typeof message === 'object') {
        record.rpc = typeof message.method === 'string' ? message.method.slice(0, 64) : 'response';
        record.idType = message.id === undefined ? null : typeof message.id;
        if (message.method === 'notifications/cancelled') record.cancelsSynthetic = message.params?.requestId === SYNTHETIC_CANCEL_ID;
        if (message.method === 'tools/call') {
          record.tool = typeof message.params?.name === 'string' ? message.params.name.slice(0, 64) : null;
          const title = message.params?.arguments?.title;
          record.title = typeof title === 'string' && Object.values(TITLES).includes(title) ? title : null;
        }
      }
      if (barrier && !barrierUsed && request.method === 'POST' && record.rpc === 'initialize') {
        barrierUsed = true; record.held = true; record.receivedAt = record.at;
        await barrier.arrive(label);
      }
      record.at = now();
      if (record.held) record.forwardTick = ++relayTick;
      const upstream = await forward(request, body);
      record.answeredAt = now();
      if (record.held) record.answerTick = ++relayTick;
      record.status = upstream.status;
      // Retry guidance is public: only a bounded whole number of seconds is kept.
      const retryAfter = upstream.headers['retry-after'];
      record.retryAfter = typeof retryAfter === 'string' && /^\d{1,5}$/.test(retryAfter) ? Number(retryAfter) : null;
      const fresh = upstream.headers['mcp-session-id'];
      if (typeof fresh === 'string') {
        sensitive.add(fresh);
        const digest = sha256(fresh);
        if (!issued.has(digest)) issued.set(digest, { label: `${label}-h${issued.size + 1}`, at: record.at });
        record.issued = issued.get(digest).label;
      }
      record.outcome = outcomeOf(upstream.body);
      if (armed && !armed.done && request.method === 'POST' && record.tool === 'knowledge_create_thread' && record.title === armed.title) {
        armed.done = true;
        // Only an answer the controller wrote after its confirmed commit is a success; anything else is relayed.
        armed.discarded = upstream.status === 200 && record.outcome?.kind === 'result' && record.outcome.isError === false;
        if (armed.discarded) { record.discarded = true; request.socket.destroy(); return; }
      }
      const headers = {};
      for (const [name, value] of Object.entries(upstream.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
      headers['content-length'] = String(upstream.body.length);
      response.writeHead(upstream.status, headers); response.end(upstream.body);
    } catch (error) {
      record.failure = error instanceof Error && /^relay_/.test(error.message) ? error.message : 'relay_failure';
      if (!response.headersSent) { response.writeHead(502, { 'content-length': '0' }); response.end(); } else response.destroy();
    }
  };
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, keepAliveTimeout: 1_000 }, (request, response) => { void handle(request, response); });
  server.maxConnections = 32;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept); });
  return {
    label, attempts, url: `http://127.0.0.1:${server.address().port}/mcp/operations`,
    issuedAt: handleLabel => [...issued.values()].find(entry => entry.label === handleLabel)?.at,
    digests: () => new Set(issued.keys()),
    /** Labels and issue times only, in issue order. */
    issuedList: () => [...issued.values()].map(entry => ({ label: entry.label, at: entry.at })),
    arm(title) { armed = { title, done: false, discarded: undefined }; },
    /** From now until the relay closes, discovery attempts are answered here and never reach the controller. */
    fence() { fenced = true; },
    get armed() { return armed; },
    close: () => new Promise(accept => { server.close(() => accept()); for (const socket of sockets) socket.destroy(); }),
  };
}

/** Whether every handle was issued on an initialize without one and then presented on every later POST. */
function handleFlow(relay) {
  const initializes = relay.attempts.filter(entry => entry.rpc === 'initialize');
  const later = relay.attempts.filter(entry => entry.method === 'POST' && entry.rpc !== 'initialize');
  const flow = {
    initializeAttempts: initializes.length,
    initializeWithHandle: initializes.filter(entry => entry.handle !== null).length,
    issuedOnInitialize: initializes.filter(entry => entry.issued !== null && entry.status === 200).length,
    issuedElsewhere: relay.attempts.filter(entry => entry.rpc !== 'initialize' && entry.issued !== null).length,
    laterPosts: later.length,
    laterPostsWithIssuedHandle: later.filter(entry => entry.handle !== null && entry.handle !== 'unknown').length,
    unknownHandles: relay.attempts.filter(entry => entry.handle === 'unknown').length,
  };
  flow.issuedThenPresented = flow.initializeAttempts >= 1 && flow.initializeWithHandle === 0 && flow.issuedOnInitialize === flow.initializeAttempts
    && flow.issuedElsewhere === 0 && flow.laterPosts >= 1 && flow.laterPostsWithIssuedHandle === flow.laterPosts && flow.unknownHandles === 0;
  return flow;
}
function attemptSummary(relay) {
  const kinds = {}, statuses = {};
  for (const entry of relay.attempts) {
    const kind = [entry.method, entry.rpc ?? '-', entry.tool].filter(Boolean).join(' ');
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    statuses[entry.status ?? 'none'] = (statuses[entry.status ?? 'none'] ?? 0) + 1;
  }
  return { total: relay.attempts.length, kinds, statuses, flow: handleFlow(relay), attempts: relay.attempts };
}
const isCoordinationRefusal = error => error?.code === -32000 && error?.data?.category === 'unauthenticated'
  && typeof error?.data?.reason === 'string' && error.data.reason.includes('coordination');
const publicOf = error => error === undefined ? null : {
  code: typeof error?.code === 'number' ? error.code : null,
  category: publicToken(error?.data?.category),
  reason: publicToken(error?.data?.reason),
};
const verdict = checks => ({ checks, observed_match: Object.values(checks).every(Boolean) });
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, keys) => isRecord(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const initializesOf = relay => relay.attempts.filter(entry => entry.method === 'POST' && entry.rpc === 'initialize');

const report = {
  schemaVersion: 2, trial: 'd1c-3-coordination-proxy', startedAt: new Date().toISOString(), result: 'pending',
  node: process.version, platform: process.platform, kernel: release(), firstUseMs: FIRST_USE_MS, idleMarginMs: IDLE_MARGIN_MS,
  proxyFlags: PROXY_FLAGS, limits: EXPECTED, scenarios: {},
  diagnostics: { source: 'POST /api/operations/diagnostics.mcp mcp.coordination', checkpoints: [] },
  memory: { metric: { rssKiB: '/proc/PID/status VmRSS', pssKiB: '/proc/PID/smaps_rollup Pss, null when unreadable' }, checkpoints: [] },
  cleanup: {},
};
const owned = { controller: undefined, controllerIdentity: undefined, selfIdentity: undefined, proxies: [], clients: [], relays: [], barrier: undefined, base: undefined };

/**
 * What the relays saw at trial time `at`: initialize outcomes, and bounds for live and unused sessions. A handle
 * closed by DELETE is not live; a used one stays live (its idle deadline is an hour); an unused one is live
 * before its first-use deadline, and within {@link EXPIRY_MARGIN_MS} of it either answer is accepted.
 */
function ledger(at) {
  const initializes = { total: 0, admitted: 0, rateRefused: 0, other: 0 };
  const sessions = { liveMin: 0, liveMax: 0, unusedMin: 0, unusedMax: 0, oldestDefiniteMs: null, oldestPossibleMs: null, youngestPossibleMs: null };
  for (const relay of owned.relays) {
    for (const entry of initializesOf(relay)) {
      if (entry.at > at) continue;
      initializes.total++;
      if (entry.status === 200) initializes.admitted++;
      else if (entry.status === 503 && entry.outcome?.reason === 'coordination_initialize_rate') initializes.rateRefused++;
      else initializes.other++;
    }
    for (const issued of relay.issuedList()) {
      if (issued.at > at) continue;
      const presented = relay.attempts.filter(entry => entry.handle === issued.label && entry.at <= at);
      if (presented.some(entry => entry.method === 'DELETE' && entry.status === 200)) continue;
      if (presented.some(entry => entry.method === 'POST' && entry.rpc === 'tools/call' && entry.outcome?.kind === 'result')) { sessions.liveMin++; sessions.liveMax++; continue; }
      const age = at - issued.at;
      if (age >= FIRST_USE_MS + EXPIRY_MARGIN_MS) continue;
      sessions.liveMax++; sessions.unusedMax++;
      if (age < FIRST_USE_MS - EXPIRY_MARGIN_MS) {
        sessions.liveMin++; sessions.unusedMin++;
        sessions.oldestDefiniteMs = Math.max(sessions.oldestDefiniteMs ?? 0, age);
      }
      sessions.oldestPossibleMs = Math.max(sessions.oldestPossibleMs ?? 0, age);
      sessions.youngestPossibleMs = Math.min(sessions.youngestPossibleMs ?? Number.MAX_SAFE_INTEGER, age);
    }
  }
  return { initializes, sessions };
}

/** One owner read of the diagnostics. The body is scanned for secrets and never kept; only `mcp.coordination` is returned. */
async function readCoordination(apiPort, token) {
  const wallBefore = Date.now(), started = now();
  const response = await within(fetch(`http://127.0.0.1:${apiPort}/api/operations/diagnostics.mcp`, { method: 'POST', body: '{}',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000) }), 12_000, 'The diagnostics read timed out.');
  const text = await within(response.text(), 5_000, 'The diagnostics body timed out.');
  const ended = now(), wallAfter = Date.now();
  check(Buffer.byteLength(text) <= DIAGNOSTICS_BYTES, 'The diagnostics response exceeded its bound.');
  let value = null;
  try { value = JSON.parse(text); } catch { /* A body that is no JSON carries nothing. */ }
  return { status: response.status, leak: leaks(text), coordination: value?.mcp?.coordination, wallBefore, wallAfter, at: Math.round((started + ended) / 2) };
}

/**
 * A diagnostics checkpoint: reads until no admission is pending or draining (bounded), then compares the
 * aggregate with what the relays observed. Only the exact documented fields are copied into the report.
 */
async function coordinationCheckpoint(label, apiPort, token) {
  check(report.diagnostics.checkpoints.length < MAX_CHECKPOINTS, 'Too many diagnostics checkpoints.');
  const until = Date.now() + DIAGNOSTICS_SETTLE_MS;
  let read, reads = 0, leaked = false;
  for (;;) {
    read = await readCoordination(apiPort, token); reads++; leaked ||= read.leak;
    const value = read.coordination;
    if ((isRecord(value) && value.pending === 0 && value.draining === 0) || Date.now() >= until) break;
    await within(delay(100), 1_000, 'The diagnostics settle wait failed.');
  }
  const c = read.coordination;
  const entry = { label, at: read.at, reads, status: read.status };
  report.diagnostics.checkpoints.push(entry);
  const shapeValid = sameKeys(c, COORDINATION_KEYS) && sameKeys(c.limiter, LIMITER_KEYS) && sameKeys(c.attempts, ATTEMPT_KEYS)
    && COUNT_KEYS.every(key => isCount(c[key])) && LIMITER_KEYS.every(key => isCount(c.limiter[key])) && ATTEMPT_KEYS.every(key => isCount(c.attempts[key]))
    && (c.oldestUnusedSeconds === null || isCount(c.oldestUnusedSeconds)) && typeof c.observedAt === 'string' && c.observedAt.length <= 40;
  if (!shapeValid) {
    Object.assign(entry, verdict({ status200: read.status === 200, shapeValid: false, noSecret: !leaked }));
    log(`Diagnostics ${label}: status ${read.status}, mcp.coordination missing or not of the documented shape.`);
    return entry;
  }
  entry.coordination = { ...Object.fromEntries(COORDINATION_KEYS.filter(key => key !== 'limiter' && key !== 'attempts').map(key => [key, c[key]])),
    limiter: Object.fromEntries(LIMITER_KEYS.map(key => [key, c.limiter[key]])), attempts: Object.fromEntries(ATTEMPT_KEYS.map(key => [key, c.attempts[key]])) };
  const expected = entry.expected = ledger(read.at);
  const { sessions, initializes } = expected;
  const observed = Date.parse(c.observedAt);
  const lowerOldestMs = sessions.oldestDefiniteMs ?? sessions.youngestPossibleMs ?? 0, upperOldestMs = sessions.oldestPossibleMs ?? 0;
  Object.assign(entry, verdict({
    status200: read.status === 200,
    shapeValid,
    noSecret: !leaked,
    observedAtIso: Number.isFinite(observed) && new Date(observed).toISOString() === c.observedAt
      && observed >= read.wallBefore - 1_000 && observed <= read.wallAfter + 1_000,
    settled: c.pending === 0 && c.draining === 0,
    slotsAreHolders: c.slots === c.legacy + c.pending + c.live + c.draining,
    oneBudgetOwner: c.largestOwnerSlots === c.slots,
    withinBounds: c.slots <= c.limit && c.largestOwnerSlots <= c.ownerLimit,
    configuredLimits: c.limit === EXPECTED.limit && c.ownerLimit === EXPECTED.ownerLimit && c.firstUseSeconds === EXPECTED.firstUseSeconds
      && LIMITER_KEYS.filter(key => key !== 'trackedOwners').every(key => c.limiter[key] === EXPECTED.limiter[key]),
    noAccountBuckets: c.limiter.trackedOwners === EXPECTED.limiter.trackedOwners,
    noLegacy: c.legacy === 0,
    liveMatchesRelays: c.live >= sessions.liveMin && c.live <= sessions.liveMax,
    unusedMatchesRelays: c.unused >= sessions.unusedMin && c.unused <= sessions.unusedMax && c.unused <= c.live,
    oldestUnused: c.unused === 0 ? c.oldestUnusedSeconds === null
      : c.oldestUnusedSeconds !== null && c.oldestUnusedSeconds <= c.firstUseSeconds
        && c.oldestUnusedSeconds * 1000 >= lowerOldestMs - 2_000 && c.oldestUnusedSeconds * 1000 <= upperOldestMs + 2_000,
    admittedMatches: c.attempts.admitted === initializes.admitted,
    rateRefusedMatches: c.attempts.rateRefused === initializes.rateRefused,
    noCapacityRefusals: c.attempts.ownerRefused === 0 && c.attempts.globalRefused === 0 && initializes.other === 0,
  }));
  log(`Diagnostics ${label}: slots ${c.slots}, live ${c.live}, unused ${c.unused}, admitted ${c.attempts.admitted}, rate-refused ${c.attempts.rateRefused} (${reads} read(s)), match ${entry.observed_match}.`);
  return entry;
}

/**
 * Memory of one owned process, or `{ owned: false }`: its start identity (and, when given, its parent) must match
 * before and after the read, so a reused PID is never measured. RSS and PSS in KiB; PSS is null when unreadable.
 */
async function processMemory(pid, identity, parent) {
  const stat = async () => {
    try { const raw = await readFile(`/proc/${pid}/stat`, 'utf8'); const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' '); return { ppid: Number(fields[1]), start: fields[19] }; }
    catch { return null; }
  };
  const before = await stat();
  if (!before || before.start !== identity || (parent !== undefined && before.ppid !== parent)) return { owned: false };
  let rssKiB = null, pssKiB = null;
  try { const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(await readFile(`/proc/${pid}/status`, 'utf8')); rssKiB = match ? Number(match[1]) : null; } catch { /* Measured as absent. */ }
  try { const match = /^Pss:\s+(\d+)\s+kB$/m.exec(await readFile(`/proc/${pid}/smaps_rollup`, 'utf8')); pssKiB = match ? Number(match[1]) : null; } catch { /* PSS unavailable. */ }
  const after = await stat();
  return after?.start === identity ? { owned: true, rssKiB, pssKiB } : { owned: false };
}

/** A memory checkpoint of the trial process (with its direct SDK clients), the controller and every started proxy. */
async function memoryCheckpoint(label, proxiesExpected) {
  check(report.memory.checkpoints.length < MAX_CHECKPOINTS, 'Too many memory checkpoints.');
  const targets = [{ role: 'trial', name: 'trial', pid: process.pid, identity: owned.selfIdentity, parent: undefined },
    { role: 'controller', name: 'controller', pid: owned.controller.pid, identity: owned.controllerIdentity, parent: process.pid },
    ...owned.proxies.filter(entry => entry.pid && entry.identity).map(entry => ({ role: 'proxy', name: entry.name, pid: entry.pid, identity: entry.identity, parent: process.pid }))];
  check(targets.length <= 2 + MAX_PROXIES, 'Too many processes to measure.');
  const at = now(), processes = [];
  for (const target of targets) processes.push({ role: target.role, name: target.name, ...(await processMemory(target.pid, target.identity, target.parent)) });
  const sum = (role, key) => { const values = processes.filter(entry => entry.role === role).map(entry => entry[key]); return values.length > 0 && values.every(isCount) ? values.reduce((a, b) => a + b, 0) : null; };
  const totals = Object.fromEntries(['trial', 'controller', 'proxy'].map(role => [role, { rssKiB: sum(role, 'rssKiB'), pssKiB: sum(role, 'pssKiB') }]));
  const entry = { label, at, processes, totals, ...verdict({
    ownershipVerified: processes.every(entry => entry.owned === true),
    rssMeasured: processes.every(entry => isCount(entry.rssKiB) && entry.rssKiB > 0),
    proxiesMeasured: processes.filter(entry => entry.role === 'proxy').length === proxiesExpected,
  }) };
  report.memory.checkpoints.push(entry);
  log(`Memory ${label}: controller ${totals.controller.rssKiB} KiB RSS, ${proxiesExpected} proxies ${totals.proxy.rssKiB ?? 0} KiB RSS, trial ${totals.trial.rssKiB} KiB RSS.`);
  return entry;
}

/** A proxy's startup as its relay saw it: both initializes (the `mcp-remote` twin and the forwarded one), discovery, retries. */
function proxyStartup(relay, tools) {
  const initializes = initializesOf(relay);
  const listed = new Set(relay.attempts.filter(entry => entry.rpc === 'tools/list' && entry.handle !== null).map(entry => entry.handle));
  const issued = initializes.map(entry => entry.issued).filter(Boolean);
  const twins = issued.filter(label => !listed.has(label));
  return {
    initializeAttempts: initializes.length,
    admittedInitializes: initializes.filter(entry => entry.status === 200 && entry.issued !== null).length,
    discoveryAttempts: relay.attempts.filter(entry => entry.rpc === 'tools/list').length,
    discoveryHandles: listed.size,
    twins: twins.length,
    twinApplicationRequests: relay.attempts.filter(entry => twins.includes(entry.handle) && (entry.rpc === 'tools/list' || entry.rpc === 'tools/call')).length,
    post404: relay.attempts.filter(entry => entry.method === 'POST' && entry.status === 404).length,
    listedTool: tools.includes('knowledge_create_thread'),
  };
}
/** Last resort if cleanup itself hangs: kill only the processes this trial started, by verified identity. */
const backstop = setTimeout(() => {
  for (const entry of [owned.controller && { pid: owned.controller.pid, identity: owned.controllerIdentity }, ...owned.proxies]) {
    if (!entry?.pid || !entry.identity || !sameProcessSync(entry.pid, entry.identity)) continue;
    try { process.kill(entry.pid, 'SIGKILL'); } catch { /* Already gone. */ }
  }
  console.error('Coordination proxy trial: cleanup exceeded its bound; owned processes were killed.');
  process.exit(1);
}, OVERALL_MS + CLEANUP_MS);
backstop.unref();

/**
 * Starts one proxy. The slot is taken synchronously, so concurrent starts cannot pass the process bound together.
 * The SDK spawns the child synchronously inside `connect`, so its PID and start identity are recorded before the
 * initialize settles, and cleanup owns the process even when that initialize fails or times out.
 */
async function startProxy(name, relay, proxy, base, token) {
  check(owned.proxies.length < MAX_PROXIES, 'The trial would exceed its proxy process bound.');
  const entry = { name, client: undefined, transport: undefined, stderr: bounded(), pid: undefined, identity: undefined };
  owned.proxies.push(entry);
  const configDirectory = join(base, 'proxy', name);
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const transport = entry.transport = new StdioClientTransport({
    command: process.execPath, cwd: base, stderr: 'pipe',
    args: [proxy.entry, relay.url, ...PROXY_FLAGS, '--header', `Authorization:\${${PROXY_HEADER_ENV}}`],
    env: isolatedEnv(base, { MCP_REMOTE_CONFIG_DIR: configDirectory, [PROXY_HEADER_ENV]: `Bearer ${token}` }),
  });
  transport.stderr?.on('data', entry.stderr.add);
  const client = entry.client = new Client({ name: `coordination-proxy-${name}`, version: '1' });
  const connecting = client.connect(transport); void connecting.catch(() => undefined);
  entry.pid = transport.pid;
  if (entry.pid) entry.identity = await startTicks(entry.pid);
  await within(connecting, 30_000, `The ${name} proxy did not initialize.`);
  return entry;
}

async function trial() {
  check(process.platform === 'linux', 'The trial reads Linux process identities.');
  owned.selfIdentity = await startTicks(process.pid);
  check(typeof owned.selfIdentity === 'string', 'The trial could not read its own process identity.');
  const proxy = await pinnedProxy();
  report.proxy = proxy.report;
  const sdk = JSON.parse(await readFile(join(root, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'), 'utf8'));
  check(sdk.version === SDK_VERSION, 'The installed MCP SDK is not 1.30.0.');
  report.sdkVersion = sdk.version;
  report.sourceCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  report.sourceDirtyPaths = (await exec('git', ['status', '--porcelain'], { cwd: root })).stdout.split('\n').filter(Boolean).length;
  report.buildFingerprint = (await readFile(join(root, 'dist', 'build-source.sha256'), 'utf8')).trim();
  report.cliSha256 = sha256(await readFile(cli));
  report.trialSha256 = sha256(await readFile(import.meta.filename));
  log(`Coordination proxy trial: source ${report.sourceCommit}, node ${report.node}, SDK ${report.sdkVersion}, ${proxy.report.name} ${proxy.report.version} (pinned SHA-256 verified)`);

  const base = owned.base = await mkdtemp(join(tmpdir(), 'wtc-coordination-proxy-'));
  const data = join(base, 'data'), state = join(base, 'state');
  for (const directory of [data, state, join(base, 'home'), join(base, 'tmp'), join(base, 'proxy')]) await mkdir(directory, { recursive: true, mode: 0o700 });
  const env = isolatedEnv(base, { WORKTREE_CONTROL_DATA_DIR: data, WORKTREE_CONTROL_STATE_DIR: state });
  const common = ['--data-dir', data, '--state-dir', state];
  const generated = await within(exec(process.execPath, [cli, 'auth', 'token', 'generate', ...common], { cwd: base, env, timeout: 30_000, maxBuffer: 64 * 1024 }), 35_000, 'Token generation timed out.');
  // The output holds the token: a parse error could quote it, so its message is never kept.
  let token;
  try { token = JSON.parse(generated.stdout).token; } catch { throw new Error('Token generation printed no JSON.'); }
  check(typeof token === 'string' && TOKEN_PATTERN.test(token), 'The synthetic installation token was not generated.');
  sensitive.add(token);
  const apiPort = await freePort(), mcpPort = await freePort();
  const controllerOut = bounded(), controllerErr = bounded();
  owned.controller = spawn(process.execPath, [cli, 'start', '--service-mode', '--no-open', '--host', '127.0.0.1', '--port', String(apiPort), '--mcp-port', String(mcpPort),
    '--web-root', join(root, 'out'), '--browse-root', base, ...common], { cwd: base, env, stdio: ['ignore', 'pipe', 'pipe'] });
  owned.controller.stdout.on('data', controllerOut.add); owned.controller.stderr.on('data', controllerErr.add);
  owned.controllerIdentity = await startTicks(owned.controller.pid);
  owned.captures = { controllerOut, controllerErr };
  const api = async (path, body) => {
    const response = await within(fetch(`http://127.0.0.1:${apiPort}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) }), 12_000, 'Controller API request timed out.');
    let value = null;
    try { value = JSON.parse(await response.text()); } catch { /* A body that is no JSON carries nothing. */ }
    return { status: response.status, value };
  };
  await poll(async () => {
    check(owned.controller.exitCode === null && owned.controller.signalCode === null, 'The synthetic controller exited before readiness.');
    // D3-2b: the shared project read, unbound (no Coordination-Session), is the readiness probe; the legacy
    // /api/knowledge route no longer serves `projects` or any content read.
    try { const ready = await api('/api/operations/project.list', {}); return ready.status === 200 && Array.isArray(ready.value?.items); } catch { return false; }
  }, 30_000, 'The synthetic controller did not become ready.');
  // D3-3b: the synthetic Knowledge project comes from the shared `project.create` without a registration, unbound and
  // as the installation (projects:create), like the readiness probe; /api/identity/admin is retired. It is created
  // before the coordination and memory baselines, so the trial's counts never see it.
  const created = await api('/api/operations/project.create', { name: 'Coordination proxy fixture' });
  const projectId = created.value?.project?.projectId;
  check(created.status === 200 && typeof projectId === 'string' && created.value.project.status === 'active' && created.value.registration === null,
    'The synthetic Knowledge project was not created.');
  const titles = async () => {
    // D3-2b: the effect count reads the shared `knowledge.threads` operation, unbound and as the installation, so it
    // opens no coordination session and moves no limiter or attempt counter. One page holds every thread the trial
    // can create; a further page would mean an uncounted effect.
    const listed = await api('/api/operations/knowledge.threads', { projectId, limit: 100 });
    check(listed.status === 200 && Array.isArray(listed.value?.items) && listed.value.nextOffset === null, 'The synthetic thread listing failed.');
    return listed.value.items.map(item => item.title);
  };
  const effects = list => Object.fromEntries(Object.entries(TITLES).map(([key, title]) => [key, list.filter(item => item === title).length]));
  const baseline = await titles();
  check(baseline.length === 0, 'The synthetic Knowledge project is not empty.');
  log(`Synthetic controller ready at ${now()} ms; Knowledge project empty.`);
  const createThread = (client, title) => client.callTool({ name: 'knowledge_create_thread', arguments: { projectId, title, body: `Synthetic ${title}.` } });
  const describe = client => client.callTool({ name: 'session_describe', arguments: {} });
  await coordinationCheckpoint('ready', apiPort, token);
  await memoryCheckpoint('ready', 0);

  // D1c-3 concurrent startup: four real `mcp-remote` proxies start at once on the one installation token, each behind
  // its own relay. The barrier holds every relay's first POST initialize (the proxy's connection-test twin) until all
  // four hold one, then forwards them in the same turn; each proxy then forwards its own client's initialize. The
  // eight initializes empty the owner bucket (burst 8), and the trial requires all of them within one refill interval.
  const barrier = owned.barrier = createBarrier(STARTUP_PROXIES.length, BARRIER_MS);
  const startupRelays = {};
  for (const name of STARTUP_PROXIES) { const relay = startupRelays[name] = await createRelay(name, mcpPort, barrier); owned.relays.push(relay); }
  const { stale: staleRelay, positive: positiveRelay, lost: lostRelay, fourth: fourthRelay } = startupRelays;
  // The direct SDK initializer is ready before the start, so only its own connect follows the startup.
  const burstRelay = await createRelay('burst', mcpPort); owned.relays.push(burstRelay);
  const burstOpen = [], connects = [];
  const connectBurst = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(burstRelay.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const client = new Client({ name: 'coordination-burst', version: '1' });
    owned.clients.push(client);
    const from = burstRelay.attempts.length;
    let failure;
    try { await within(client.connect(transport), 15_000, 'A burst initialize did not settle.'); } catch (error) { failure = error ?? new Error('failed'); }
    const attempt = burstRelay.attempts.slice(from).find(entry => entry.method === 'POST' && entry.rpc === 'initialize');
    const observed = { seq: attempt?.seq ?? null, at: attempt?.at ?? null, answeredAt: attempt?.answeredAt ?? null, status: attempt?.status ?? null };
    if (failure === undefined) {
      check(typeof transport.sessionId === 'string', 'A burst initialize issued no handle.');
      sensitive.add(transport.sessionId);
      burstOpen.push({ client, transport });
      return { admitted: true, ...observed };
    }
    await client.close().catch(() => undefined);
    owned.clients.splice(owned.clients.indexOf(client), 1);
    // Only the SDK's HTTP refusal is an outcome here; a timeout or any other failure ends the trial.
    if (typeof failure.code !== 'number') throw /^(A burst|Absolute)/.test(failure.message ?? '') ? failure : new Error('A burst initialize failed without an HTTP status.');
    return { admitted: false, clientCode: failure.code, ...observed, retryAfter: attempt?.retryAfter ?? null, outcome: attempt?.outcome ?? null };
  };
  // allSettled: every launch has spawned (or failed) and settled before anything else runs, so no late start races
  // the checks or cleanup, and cleanup owns every spawned process whatever its initialize did.
  const started = await Promise.allSettled(STARTUP_PROXIES.map(name => startProxy(name, startupRelays[name], proxy, base, token)));
  check(barrier.state.status === 'released', 'The startup barrier did not gather the four first initializes within its bound.');
  check(started.every(entry => entry.status === 'fulfilled'), 'A concurrently started proxy did not initialize.');
  const [stale, positive, lost, fourth] = started.map(entry => entry.value);
  const startupInitializes = STARTUP_PROXIES.flatMap(name => initializesOf(startupRelays[name])).sort((a, b) => a.at - b.at);

  // D1c-3 limiter, at once: the direct SDK client's initialize, the ninth on the token, must meet the bucket the
  // startup emptied. Its answer arriving less than one refill interval after the first forwarded initialize brackets
  // the limiter's own readings, so no refill can have been granted in between. Should the limiter admit it, the loop
  // continues within the bound the bucket implies and the startup verdict fails; the configured limits are unchanged.
  const firstInitializeAt = Math.min(...owned.relays.flatMap(relay => initializesOf(relay).map(entry => entry.at)));
  const burstBound = Math.min(MAX_BURST, EXPECTED.limiter.ownerBurst + Math.ceil((now() - firstInitializeAt) / EXPECTED.limiter.ownerRefillMs) + 1);
  while (connects.length < burstBound && connects.every(entry => entry.admitted)) connects.push(await connectBurst());
  const ninth = connects[0];
  const held = STARTUP_PROXIES.map(name => {
    const entry = startupRelays[name].attempts.find(attempt => attempt.held === true);
    return { proxy: name, receivedAt: entry?.receivedAt ?? null, forwardedAt: entry?.at ?? null, answeredAt: entry?.answeredAt ?? null,
      forwardTick: entry?.forwardTick ?? null, answerTick: entry?.answerTick ?? null, status: entry?.status ?? null };
  });
  const forwardedMs = startupInitializes.map(entry => entry.at);
  const firstForwardedAt = forwardedMs[0] ?? null;
  const startupWindow = { barrier: { ...barrier.state }, held, forwardedMs, statuses: startupInitializes.map(entry => entry.status),
    spanMs: firstForwardedAt === null ? null : forwardedMs.at(-1) - firstForwardedAt, refillMs: EXPECTED.limiter.ownerRefillMs,
    ninth: ninth === undefined ? null : { forwardedAt: ninth.at, answeredAt: ninth.answeredAt, admitted: ninth.admitted, status: ninth.status,
      afterFirstMs: typeof ninth.answeredAt === 'number' && firstForwardedAt !== null ? ninth.answeredAt - firstForwardedAt : null } };
  report.scenarios.startup = { window: startupWindow };
  log(`Startup: barrier released at ${startupWindow.barrier.releasedAt} ms; ${forwardedMs.length} initializes forwarded within ${startupWindow.spanMs} ms; ninth ${ninth?.admitted ? 'admitted' : 'refused'}, answered ${startupWindow.ninth?.afterFirstMs} ms after the first.`);
  const firstRefusal = connects.find(entry => !entry.admitted);
  check(firstRefusal, 'The initialize limiter refused no attempt within its bound.');

  // Discovery on each proxy, after the limiter's answer. The stale session then idles: no request of it for 120 s.
  const staleTools = (await within(stale.client.listTools(), 15_000, 'Stale discovery timed out.')).tools.map(tool => tool.name);
  const positiveTools = (await within(positive.client.listTools(), 15_000, 'Positive discovery timed out.')).tools.map(tool => tool.name);
  const lostTools = (await within(lost.client.listTools(), 15_000, 'Lost-answer discovery timed out.')).tools.map(tool => tool.name);
  const fourthTools = (await within(fourth.client.listTools(), 15_000, 'Fourth discovery timed out.')).tools.map(tool => tool.name);
  const staleList = staleRelay.attempts.find(entry => entry.rpc === 'tools/list');
  check(staleList && staleList.handle !== null && staleList.handle !== 'unknown', 'Discovery did not present an issued handle.');
  const staleIssuedAt = staleRelay.issuedAt(staleList.handle);
  log(`Stale session issued; discovery listed ${staleTools.length} tools; idle until ${staleIssuedAt + FIRST_USE_MS + IDLE_MARGIN_MS} ms.`);

  // Each relay counts that proxy's initializes (its unused twin and the forwarded one), discovery and retries.
  const startupClients = { stale: proxyStartup(staleRelay, staleTools), positive: proxyStartup(positiveRelay, positiveTools),
    lost: proxyStartup(lostRelay, lostTools), fourth: proxyStartup(fourthRelay, fourthTools) };
  const startupEntries = Object.values(startupClients);
  const numeric = list => list.length > 0 && list.every(value => typeof value === 'number');
  const received = held.map(entry => entry.receivedAt), heldForwarded = held.map(entry => entry.forwardedAt);
  const forwardTicks = held.map(entry => entry.forwardTick), answerTicks = held.map(entry => entry.answerTick);
  const heldMeasured = startupWindow.barrier.status === 'released' && [received, heldForwarded, forwardTicks, answerTicks].every(numeric);
  report.scenarios.startup = { credential: 'one shared installation token', window: startupWindow, clients: startupClients, ...verdict({
    fourProxiesAlive: [stale, positive, lost, fourth].every(entry => entry.pid && entry.identity && sameProcessSync(entry.pid, entry.identity)),
    barrierHeldEveryFirstInitialize: heldMeasured && startupWindow.barrier.arrivals === STARTUP_PROXIES.length,
    heldUntilAllArrived: heldMeasured && Math.max(...received) <= startupWindow.barrier.releasedAt && Math.min(...heldForwarded) >= startupWindow.barrier.releasedAt,
    // Every held initialize was forwarded before the controller answered any of them.
    inFlightTogether: heldMeasured && Math.max(...forwardTicks) < Math.min(...answerTicks),
    eightForwardedWithinRefill: startupInitializes.length === 2 * STARTUP_PROXIES.length && startupInitializes.every(entry => entry.status === 200)
      && typeof startupWindow.spanMs === 'number' && startupWindow.spanMs < EXPECTED.limiter.ownerRefillMs,
    discoveryListedTool: startupEntries.every(entry => entry.listedTool),
    twoAdmittedInitializesEach: startupEntries.every(entry => entry.initializeAttempts === 2 && entry.admittedInitializes === 2),
    oneDiscoveryBindingEach: startupEntries.every(entry => entry.discoveryHandles === 1),
    oneUnusedTwinEach: startupEntries.every(entry => entry.twins === 1 && entry.twinApplicationRequests === 0),
    noPost404: startupEntries.every(entry => entry.post404 === 0),
  }) };
  log(`Startup: 4 concurrent proxies on one token, initializes ${startupEntries.map(entry => entry.initializeAttempts).join('/')}, match ${report.scenarios.startup.observed_match}.`);
  await coordinationCheckpoint('startup', apiPort, token);
  await memoryCheckpoint('startup', 4);

  // Bindings that already exist keep working while new initializes are refused. Each round of reads is followed by
  // one more initialize: a refused one brackets the reads between two refusals, so no refill arrived in between. If a
  // refill did arrive, that probe consumes it and the second round's probe meets the emptied bucket.
  const fourthHandle = fourthRelay.attempts.find(entry => entry.rpc === 'tools/list')?.handle ?? null;
  const lostHandle = lostRelay.attempts.find(entry => entry.rpc === 'tools/list')?.handle ?? null;
  const boundReads = [];
  let bracket;
  for (let round = 1; round <= 2 && !bracket; round++) {
    const from = now();
    const described = await within(describe(fourth.client), 15_000, 'A bound read while limited timed out.');
    const listing = await within(lost.client.listTools(), 15_000, 'A bound listing while limited timed out.');
    const describeAttempt = fourthRelay.attempts.filter(entry => entry.tool === 'session_describe' && entry.at >= from).at(-1);
    const listAttempt = lostRelay.attempts.filter(entry => entry.rpc === 'tools/list' && entry.at >= from).at(-1);
    boundReads.push({ round,
      describeSucceeded: described?.isError !== true && describeAttempt?.status === 200 && describeAttempt?.outcome?.kind === 'result'
        && fourthHandle !== null && describeAttempt.handle === fourthHandle,
      listingSucceeded: Array.isArray(listing?.tools) && listing.tools.length > 0 && listAttempt?.status === 200 && listAttempt?.outcome?.kind === 'result'
        && lostHandle !== null && listAttempt.handle === lostHandle });
    const probe = await connectBurst(); connects.push(probe);
    if (!probe.admitted) bracket = probe;
  }
  await within(delay(SETTLE_MS), SETTLE_MS + 1_000, 'Settle wait failed.');
  const refusals = connects.filter(entry => !entry.admitted), lastRefusal = refusals.at(-1);
  const burstInitializes = initializesOf(burstRelay);
  const limiterChecks = {
    ninthRefused: ninth !== undefined && ninth.admitted === false,
    ninthWithinRefill: typeof startupWindow.ninth?.afterFirstMs === 'number' && startupWindow.ninth.afterFirstMs < EXPECTED.limiter.ownerRefillMs,
    refusedWithinBound: connects.indexOf(firstRefusal) < burstBound,
    refusal503WithRetryAfter: refusals.every(entry => entry.status === 503 && entry.clientCode === 503
      && Number.isInteger(entry.retryAfter) && entry.retryAfter >= 1 && entry.retryAfter <= MAX_RETRY_AFTER_S),
    rateReason: refusals.every(entry => entry.outcome?.kind === 'http-envelope' && entry.outcome.category === 'busy' && entry.outcome.reason === 'coordination_initialize_rate'),
    oneInitializePerConnect: burstInitializes.length === connects.length && burstInitializes.every(entry => entry.handle === null),
    noAutomaticRetry: typeof lastRefusal.seq === 'number' && burstRelay.attempts.every(entry => entry.method !== 'POST' || entry.seq <= lastRefusal.seq),
    boundReadsContinued: boundReads.length > 0 && boundReads.every(entry => entry.describeSucceeded && entry.listingSucceeded),
    readsBetweenRefusals: bracket !== undefined,
  };
  await coordinationCheckpoint('limited', apiPort, token);
  await memoryCheckpoint('limited', 4);
  for (const { client, transport } of burstOpen.splice(0)) {
    await within(transport.terminateSession(), 15_000, 'A burst DELETE timed out.');
    await client.close(); owned.clients.splice(owned.clients.indexOf(client), 1);
  }
  const burstAdmitted = connects.filter(entry => entry.admitted).length;
  limiterChecks.admittedSessionsClosed = burstRelay.attempts.filter(entry => entry.method === 'DELETE' && entry.status === 200).length === burstAdmitted;
  const limiterData = { bound: burstBound, connects: connects.length, admitted: burstAdmitted, refused: refusals.length,
    retryAfterSeconds: refusals.map(entry => entry.retryAfter), boundReads, attempts: attemptSummary(burstRelay) };
  log(`Limiter: ${burstAdmitted} burst initialize(s) admitted, ${refusals.length} refused (Retry-After ${limiterData.retryAfterSeconds.join('/')} s), bound reads ${limiterChecks.boundReadsContinued}.`);

  // Genuine proxy success on a proxy already running; the stale session keeps idling.
  const positiveResult = await within(createThread(positive.client, TITLES.positive), 20_000, 'The positive control timed out.');
  await within(delay(SETTLE_MS), SETTLE_MS + 1_000, 'Settle wait failed.');
  const positiveEffects = effects(await titles());
  const positiveCalls = positiveRelay.attempts.filter(entry => entry.title === TITLES.positive);
  report.scenarios.positive = { attempts: attemptSummary(positiveRelay), effects: positiveEffects.positive, ...verdict({
    discoveryListedTool: positiveTools.includes('knowledge_create_thread'),
    callSucceeded: positiveResult?.isError !== true,
    oneAttempt: positiveCalls.length === 1 && positiveCalls[0].status === 200 && positiveCalls[0].outcome?.kind === 'result',
    oneEffect: positiveEffects.positive === 1,
    issuedThenPresented: handleFlow(positiveRelay).issuedThenPresented,
  }) };
  log(`Positive control: ${positiveCalls.length} call attempt(s), ${positiveEffects.positive} effect(s), match ${report.scenarios.positive.observed_match}.`);

  // Lost answer: the relay discards the committed success of one write; the proxy must not resend it.
  const lostArmedAt = lostRelay.attempts.length;
  lostRelay.arm(TITLES.lost);
  let lostError, lostResult;
  try { lostResult = await within(createThread(lost.client, TITLES.lost), 40_000, 'The lost-answer call did not settle.'); } catch (error) { lostError = error; }
  await within(delay(SETTLE_MS * 2), SETTLE_MS * 2 + 1_000, 'Settle wait failed.');
  const lostCalls = lostRelay.attempts.filter(entry => entry.title === TITLES.lost);
  const afterLoss = lostRelay.attempts.slice(lostArmedAt);
  let lostRead, lostReadError;
  try { lostRead = await within(lost.client.callTool({ name: 'session_describe', arguments: {} }), 15_000, 'The read after the lost answer timed out.'); } catch (error) { lostReadError = error; }
  const lostReadAttempt = lostRelay.attempts.filter(entry => entry.tool === 'session_describe').at(-1);
  const lostEffects = effects(await titles());
  report.scenarios.lostAnswer = { attempts: attemptSummary(lostRelay), effects: lostEffects.lost, clientError: publicOf(lostError),
    clientErrorKind: lostError === undefined ? null : lostError?.name ?? 'Error', readAfter: publicOf(lostReadError), ...verdict({
      committedAnswerDiscarded: lostRelay.armed?.discarded === true && lostCalls[0]?.discarded === true,
      // The proxy's own JSON-RPC error for a failed send, not this trial's timeout.
      proxyAnsweredError: lostResult === undefined && typeof lostError?.code === 'number',
      oneAttemptNoResend: lostCalls.length === 1,
      noReinitialize: afterLoss.every(entry => entry.rpc !== 'initialize'),
      oneDurableEffect: lostEffects.lost === 1,
      sameSessionStillBound: lostReadError === undefined && lostRead?.isError !== true && lostReadAttempt?.handle === lostCalls[0]?.handle,
      issuedThenPresented: handleFlow(lostRelay).issuedThenPresented,
    }) };
  log(`Lost answer: ${lostCalls.length} call attempt(s), discarded ${lostRelay.armed?.discarded === true}, client error code ${report.scenarios.lostAnswer.clientError?.code ?? 'none'}, ${lostEffects.lost} effect(s), match ${report.scenarios.lostAnswer.observed_match}.`);

  // The late first use: a write on the stale session after more than 120 s of real idle time.
  const wait = staleIssuedAt + FIRST_USE_MS + IDLE_MARGIN_MS - now();
  if (wait > 0) await within(delay(wait, undefined, { signal: overall.signal }), wait + 5_000, 'The idle wait failed.');
  const staleBefore = staleRelay.attempts.length;
  let staleError, staleResult;
  try { staleResult = await within(createThread(stale.client, TITLES.stale), 20_000, 'The stale write did not settle.'); } catch (error) { staleError = error; }
  let refusedAgain;
  try { await within(stale.client.listTools(), 15_000, 'The read after the stale refusal did not settle.'); } catch (error) { refusedAgain = error; }
  await within(delay(SETTLE_MS), SETTLE_MS + 1_000, 'Settle wait failed.');
  const staleAfter = staleRelay.attempts.slice(staleBefore);
  const staleCalls = staleRelay.attempts.filter(entry => entry.title === TITLES.stale);
  // Any POST on that session between discovery and the late write (a refused SSE GET is no request of the session).
  const idleTraffic = staleRelay.attempts.filter(entry => entry.method === 'POST' && entry.seq > staleList.seq && entry.seq <= staleBefore && entry.handle === staleList.handle);
  const staleIdleMs = staleCalls[0] ? staleCalls[0].at - staleIssuedAt : null;
  const staleEffects = effects(await titles());
  report.scenarios.staleFirstUse = { attempts: attemptSummary(staleRelay), idleMs: staleIdleMs, effects: staleEffects.stale,
    clientError: publicOf(staleError), readAfter: publicOf(refusedAgain), ...verdict({
      discoveryBeforeFirstUse: staleTools.includes('knowledge_create_thread') && staleList.status === 200,
      idleWindowQuiet: idleTraffic.length === 0,
      idleAtLeastFirstUse: typeof staleIdleMs === 'number' && staleIdleMs >= FIRST_USE_MS,
      typedStaleError: staleResult === undefined && isCoordinationRefusal(staleError),
      jsonRpcOverHttp200: staleCalls[0]?.status === 200 && staleCalls[0]?.outcome?.kind === 'jsonrpc-error' && staleCalls[0]?.outcome?.code === -32000,
      oneAttemptNoResend: staleCalls.length === 1,
      noReinitialize: staleAfter.every(entry => entry.rpc !== 'initialize'),
      noPost404: staleRelay.attempts.every(entry => entry.method !== 'POST' || entry.status !== 404),
      zeroEffects: staleEffects.stale === 0,
      staleBindingStaysRefused: isCoordinationRefusal(refusedAgain),
      issuedThenPresented: handleFlow(staleRelay).issuedThenPresented,
    }) };
  log(`Stale first use: idle ${staleIdleMs} ms, ${staleCalls.length} call attempt(s), reason ${report.scenarios.staleFirstUse.clientError?.reason ?? 'none'}, ${staleEffects.stale} effect(s), match ${report.scenarios.staleFirstUse.observed_match}.`);

  // D1c-3 stale notification: the expired binding's row is gone. Through the same pinned proxy, one well-formed
  // cancellation for a request ID the session never used. The client's call resolves once the proxy has the line, so
  // the relay's evidence is awaited (bounded). From here the stale relay answers every discovery attempt itself; its
  // startup discovery came earlier. The verdict closes at the final tally, covering the rest of the trial.
  const notifyFrom = staleRelay.attempts.length;
  const startupDiscovery = staleRelay.attempts.filter(entry => entry.discovery).length;
  const notifyTitles = (await titles()).length;
  staleRelay.fence();
  let notifyError;
  try {
    await within(stale.client.notification({ method: 'notifications/cancelled', params: { requestId: SYNTHETIC_CANCEL_ID, reason: 'coordination-proxy synthetic cancellation' } }),
      10_000, 'The stale notification was not written.');
  } catch (error) { notifyError = error; }
  const relayed = await poll(() => staleRelay.attempts.slice(notifyFrom).find(entry => entry.rpc === 'notifications/cancelled' && (entry.status !== null || entry.failure)),
    10_000, 'The stale notification did not reach its relay.').catch(() => undefined);
  await within(delay(SETTLE_MS), SETTLE_MS + 1_000, 'Settle wait failed.');
  let noticeReadError;
  try { await within(stale.client.listTools(), 15_000, 'The read after the stale notification did not settle.'); } catch (error) { noticeReadError = error; }
  const noticeTitles = (await titles()).length;
  log(`Stale notification: relayed ${relayed !== undefined}, status ${relayed?.status ?? 'none'}, reason ${relayed?.outcome?.reason ?? 'none'}, read refused ${isCoordinationRefusal(noticeReadError)}.`);

  // D1c-3 recovery after the stale first use: an explicitly started fresh proxy (a new process, stdio transport and
  // client) initializes its own bindings after the limiter refilled, replays nothing and calls a tool. The original
  // stale binding stays refused and is not reinitialized.
  const recoveryRelay = await createRelay('recovery', mcpPort); owned.relays.push(recoveryRelay);
  const recovery = await startProxy('recovery', recoveryRelay, proxy, base, token);
  const recoveryTools = (await within(recovery.client.listTools(), 15_000, 'Recovery discovery timed out.')).tools.map(tool => tool.name);
  let recoveryRead, recoveryError;
  try { recoveryRead = await within(describe(recovery.client), 15_000, 'The recovery tool call timed out.'); } catch (error) { recoveryError = error; }
  let staleStillRefused;
  try { await within(stale.client.listTools(), 15_000, 'The stale read after recovery did not settle.'); } catch (error) { staleStillRefused = error; }
  await within(delay(SETTLE_MS), SETTLE_MS + 1_000, 'Settle wait failed.');
  const recoveryStartup = proxyStartup(recoveryRelay, recoveryTools);
  const recoveryInitializes = initializesOf(recoveryRelay);
  const recoveryHandle = recoveryRelay.attempts.find(entry => entry.rpc === 'tools/list')?.handle ?? null;
  const recoveryCall = recoveryRelay.attempts.find(entry => entry.tool === 'session_describe');
  const staleHandles = staleRelay.digests(), recoveryHandles = recoveryRelay.digests();
  const recoveryEffects = effects(await titles());
  report.scenarios.staleRecovery = { attempts: attemptSummary(recoveryRelay), startup: recoveryStartup, toolError: publicOf(recoveryError),
    staleReadAfter: publicOf(staleStillRefused), ...verdict({
      freshProcess: Boolean(recovery.pid && recovery.identity) && recovery.pid !== stale.pid,
      freshInitializes: recoveryStartup.initializeAttempts === 2 && recoveryStartup.admittedInitializes === 2 && recoveryStartup.post404 === 0,
      newBinding: recoveryHandles.size === 2 && ![...recoveryHandles].some(digest => staleHandles.has(digest)),
      noReplay: recoveryRelay.attempts.every(entry => entry.tool !== 'knowledge_create_thread')
        && staleRelay.attempts.filter(entry => entry.title === TITLES.stale).length === 1,
      successfulTool: recoveryError === undefined && recoveryRead?.isError !== true && recoveryCall?.status === 200
        && recoveryCall?.outcome?.kind === 'result' && recoveryHandle !== null && recoveryCall.handle === recoveryHandle,
      originalStillRefused: isCoordinationRefusal(staleStillRefused),
      originalNotReinitialized: initializesOf(staleRelay).length === 2,
      zeroStaleEffects: recoveryEffects.stale === 0,
      issuedThenPresented: handleFlow(recoveryRelay).issuedThenPresented,
    }) };
  log(`Stale recovery: fresh proxy initializes ${recoveryStartup.initializeAttempts}, tool ${report.scenarios.staleRecovery.checks.successfulTool}, original refused ${report.scenarios.staleRecovery.checks.originalStillRefused}, match ${report.scenarios.staleRecovery.observed_match}.`);
  // The limiter verdict closes here: a new connection after the last refusal's Retry-After was admitted after real refill.
  limiterChecks.laterInitializeAfterRefill = recoveryInitializes.length > 0 && recoveryInitializes[0].status === 200
    && typeof lastRefusal.at === 'number' && Number.isInteger(lastRefusal.retryAfter) && recoveryInitializes[0].at >= lastRefusal.at + lastRefusal.retryAfter * 1000;
  report.scenarios.limiter = { ...limiterData, ...verdict(limiterChecks) };
  log(`Limiter: match ${report.scenarios.limiter.observed_match}.`);

  // D1c-3 used-session idle: the positive proxy's binding, used once, idles for more than 120 s and then serves an
  // actual call. First-use expiry does not apply to a used session; the proxy must neither reinitialize nor resend.
  const positiveUse = positiveCalls[0];
  check(positiveUse && typeof positiveUse.at === 'number', 'The positive control recorded no use.');
  const usedWait = positiveUse.at + FIRST_USE_MS + IDLE_MARGIN_MS - now();
  if (usedWait > 0) await within(delay(usedWait, undefined, { signal: overall.signal }), usedWait + 5_000, 'The used-session idle wait failed.');
  const usedBefore = positiveRelay.attempts.length;
  let usedRead, usedError;
  try { usedRead = await within(describe(positive.client), 15_000, 'The call after the idle used session timed out.'); } catch (error) { usedError = error; }
  const usedAfter = positiveRelay.attempts.slice(usedBefore);
  const usedCall = usedAfter.find(entry => entry.tool === 'session_describe');
  const usedIdleTraffic = positiveRelay.attempts.filter(entry => entry.method === 'POST' && entry.seq > positiveUse.seq && entry.seq <= usedBefore && entry.handle === positiveUse.handle);
  const usedIdleMs = usedCall ? usedCall.at - positiveUse.at : null;
  report.scenarios.usedIdle = { idleMs: usedIdleMs, clientError: publicOf(usedError), ...verdict({
    idleWindowQuiet: usedIdleTraffic.length === 0,
    idleBeyondFirstUse: typeof usedIdleMs === 'number' && usedIdleMs > FIRST_USE_MS,
    callSucceeded: usedError === undefined && usedRead?.isError !== true && usedCall?.status === 200 && usedCall?.outcome?.kind === 'result',
    sameBinding: positiveUse.handle !== null && usedCall?.handle === positiveUse.handle,
    noReinitialize: usedAfter.every(entry => entry.rpc !== 'initialize') && initializesOf(positiveRelay).length === 2,
    noPost404: usedAfter.every(entry => entry.method !== 'POST' || entry.status !== 404),
  }) };
  log(`Used idle: ${usedIdleMs} ms idle, call ${report.scenarios.usedIdle.checks.callSucceeded}, match ${report.scenarios.usedIdle.observed_match}.`);
  await coordinationCheckpoint('afterIdle', apiPort, token);
  await memoryCheckpoint('afterIdle', 5);

  // A fresh, independent initialize by the direct SDK client after the refusal, then its explicit DELETE close.
  const directRelay = await createRelay('direct', mcpPort); owned.relays.push(directRelay);
  const directTransport = new StreamableHTTPClientTransport(new URL(directRelay.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const direct = new Client({ name: 'coordination-direct', version: '1' });
  owned.clients.push(direct);
  await within(direct.connect(directTransport), 15_000, 'The fresh initialize timed out.');
  const freshHandle = directTransport.sessionId;
  check(typeof freshHandle === 'string', 'The fresh initialize issued no handle.');
  sensitive.add(freshHandle);
  const protocolVersion = directTransport.protocolVersion;
  const described = await within(direct.callTool({ name: 'session_describe', arguments: {} }), 15_000, 'The fresh session read timed out.');
  await within(directTransport.terminateSession(), 15_000, 'The DELETE close timed out.');
  const closedCleared = directTransport.sessionId === undefined;
  const closedProbe = await within(fetch(directRelay.url, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': freshHandle,
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'tools/call', params: { name: 'session_describe', arguments: {} } }) }), 12_000, 'The closed-handle probe timed out.');
  let closedOutcome = null;
  try { const body = await closedProbe.json(); closedOutcome = { code: body?.error?.code, data: body?.error?.data }; } catch { /* No JSON-RPC body. */ }
  await direct.close(); owned.clients.splice(owned.clients.indexOf(direct), 1);
  const deletes = directRelay.attempts.filter(entry => entry.method === 'DELETE');
  const directFresh = directRelay.attempts.find(entry => entry.rpc === 'initialize');
  const staleDigests = staleRelay.digests();
  report.scenarios.freshInitialize = { attempts: attemptSummary(directRelay), closedProbe: { status: closedProbe.status, ...publicOf(closedOutcome) }, ...verdict({
    freshInitializeIssued: directFresh?.status === 200 && directFresh?.issued !== null,
    independentOfStale: ![...directRelay.digests()].some(digest => staleDigests.has(digest)),
    boundReadSucceeded: described?.isError !== true,
    deleteClosed: deletes.length === 1 && deletes[0].status === 200 && deletes[0].handle === directFresh?.issued && closedCleared,
    closedHandleRefused: closedProbe.status === 200 && isCoordinationRefusal(closedOutcome),
    issuedThenPresented: handleFlow(directRelay).issuedThenPresented,
  }) };
  log(`Fresh initialize: DELETE ${deletes[0]?.status ?? 'none'}, closed handle refused ${report.scenarios.freshInitialize.checks.closedHandleRefused}, match ${report.scenarios.freshInitialize.observed_match}.`);

  const finalTitles = await titles(), final = effects(finalTitles);
  report.effects = { ...final, total: finalTitles.length, expected: { positive: 1, stale: 0, lost: 1, total: 2 } };
  report.effects.observed_match = final.positive === 1 && final.stale === 0 && final.lost === 1 && finalTitles.length === 2;
  log(`Effects: positive ${final.positive}, stale ${final.stale}, lost ${final.lost}, total ${report.effects.total}.`);

  // The stale notification's verdict, over everything its relay saw from the notification to this tally.
  const afterNotice = staleRelay.attempts.slice(notifyFrom);
  const notices = afterNotice.filter(entry => entry.rpc === 'notifications/cancelled');
  const notice = notices[0], noticeOutcome = notice?.outcome ?? null, staleHandle = staleList.handle;
  report.scenarios.staleNotification = { requestIdType: typeof SYNTHETIC_CANCEL_ID, startupDiscovery, attemptsAfter: afterNotice.length,
    status: notice?.status ?? null, outcome: noticeOutcome, readAfter: publicOf(noticeReadError), ...verdict({
      notificationWritten: notifyError === undefined,
      relayedWithinBound: relayed !== undefined && relayed === notice,
      onePost: notices.length === 1 && notice.method === 'POST',
      // Numbers and strings are distinct IDs: no request of this session carried a string ID.
      syntheticAbsentId: notice?.cancelsSynthetic === true && notice.idType === null && staleRelay.attempts.every(entry => entry.idType !== 'string'),
      sameHandle: staleHandle !== null && notice?.handle === staleHandle && staleCalls[0]?.handle === staleHandle,
      http409: notice?.status === 409 && notice.failure === undefined && notice.fenced === undefined,
      conflictEnvelope: noticeOutcome?.kind === 'http-envelope' && noticeOutcome.category === 'conflict' && noticeOutcome.status === 409
        && NOTIFICATION_REASONS.includes(noticeOutcome.reason) && noticeOutcome.retry === 'none' && noticeOutcome.effect === null,
      noReinitialize: afterNotice.every(entry => entry.rpc !== 'initialize') && initializesOf(staleRelay).length === 2,
      noDiscovery: afterNotice.every(entry => !entry.discovery && entry.fenced === undefined),
      // Besides the notification, only this trial's own stale reads, each refused over HTTP 200.
      onlyExpectedRequests: afterNotice.every(entry => entry === notice || (entry.method === 'POST' && entry.rpc === 'tools/list'
        && entry.handle === staleHandle && entry.status === 200 && entry.outcome?.kind === 'jsonrpc-error')),
      noDurableEffect: noticeTitles === notifyTitles && finalTitles.length === notifyTitles,
      staleReadStillRefused: isCoordinationRefusal(noticeReadError),
      proxyAlive: Boolean(stale.pid && stale.identity) && sameProcessSync(stale.pid, stale.identity),
    }) };
  log(`Stale notification: ${notices.length} POST(s), status ${notice?.status ?? 'none'}, ${afterNotice.filter(entry => entry.discovery).length} discovery attempt(s) after it, match ${report.scenarios.staleNotification.observed_match}.`);
  await coordinationCheckpoint('final', apiPort, token);
  await memoryCheckpoint('final', 5);
}

async function cleanup() {
  const cleanupTimer = setTimeout(() => cleanupBound.abort(), CLEANUP_MS - 5_000); cleanupTimer.unref();
  const bound = cleanupBound.signal;
  const step = async (name, work) => {
    try { await within(work(), 25_000, `Cleanup step ${name} timed out.`, bound); report.cleanup[name] = 'passed'; }
    catch (error) { report.cleanup[name] = redact(error?.message ?? 'failed').slice(0, 200); }
  };
  await step('directClients', async () => { for (const client of owned.clients.splice(0)) await client.close().catch(() => undefined); });
  await step('proxies', async () => {
    // Up to five proxies close concurrently, so the step stays within its bound; each is still verified on its own.
    const exits = (await Promise.all(owned.proxies.map(async entry => {
      // A proxy whose initialize failed still has a child: take its identity before the transport forgets the PID.
      if (!entry.identity && entry.transport?.pid) { entry.pid = entry.transport.pid; entry.identity = await startTicks(entry.pid); }
      await entry.client?.close().catch(() => undefined);
      if (!entry.pid || !entry.identity) return null;
      let exited = await poll(() => exitedOwned(entry.pid, entry.identity), 10_000, 'proxy exit', bound).catch(() => false);
      if (!exited && sameProcessSync(entry.pid, entry.identity)) {
        try { process.kill(entry.pid, 'SIGKILL'); } catch { /* Already gone. */ }
        exited = await poll(() => exitedOwned(entry.pid, entry.identity), 5_000, 'proxy kill', bound).catch(() => false);
      }
      return exited;
    }))).filter(exited => exited !== null);
    report.proxyProcesses = { started: owned.proxies.length, confirmedExited: exits.filter(Boolean).length,
      stderrBytes: owned.proxies.map(entry => entry.stderr.total), stderrLeak: owned.proxies.some(entry => leaks(entry.stderr.text())) };
    check(exits.every(Boolean), 'An owned proxy process did not exit.');
  });
  // Recorded after every proxy closed: a proxy's own DELETE on close, if any, is counted here.
  report.proxyCloseDeletes = Object.fromEntries(owned.relays.map(relay => [relay.label, relay.attempts.filter(entry => entry.method === 'DELETE').length]));
  await step('relays', async () => { owned.barrier?.cancel(); for (const relay of owned.relays) await relay.close(); });
  await step('controller', async () => {
    const child = owned.controller;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const stopped = await poll(async () => child.exitCode !== null || child.signalCode !== null, 20_000, 'controller exit', bound).catch(() => false);
      if (!stopped) {
        child.kill('SIGKILL');
        await poll(async () => child.exitCode !== null || child.signalCode !== null, 5_000, 'controller kill', bound);
        throw new Error('The controller needed SIGKILL.');
      }
    }
    report.controllerExit = { code: child.exitCode, signal: child.signalCode };
    check(child.exitCode === 0, 'The synthetic controller did not stop cleanly.');
  });
  const controllerGone = !owned.controller || owned.controller.exitCode !== null || owned.controller.signalCode !== null;
  if (owned.base && controllerGone) {
    await step('leakScan', async () => {
      const scan = { files: 0, bytes: 0, handleHits: 0, tokenHits: 0 };
      const walk = async (directory, tokenScope) => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) { await walk(path, tokenScope || entry.name === 'proxy' || entry.name === 'home'); continue; }
          if (!entry.isFile()) continue;
          check(++scan.files <= 4_000, 'The leak scan exceeded its file bound.');
          const content = (await readFile(path)).toString('latin1');
          scan.bytes += content.length;
          check(scan.bytes <= 512 * 1024 * 1024, 'The leak scan exceeded its byte bound.');
          if (leaks(content, { token: false })) scan.handleHits++;
          if (tokenScope && leaks(content)) scan.tokenHits++;
        }
      };
      await walk(owned.base, false);
      const captures = owned.captures ? [owned.captures.controllerOut.text(), owned.captures.controllerErr.text()] : [];
      report.leakScan = { ...scan, controllerOutputLeak: captures.some(text => leaks(text)), consoleLeak: leaks(lines.join('\n')) };
      check(scan.handleHits === 0 && scan.tokenHits === 0 && !report.leakScan.controllerOutputLeak && !report.leakScan.consoleLeak, 'A secret was found in trial files or output.');
    });
    await step('temporaryState', () => rm(owned.base, { recursive: true, force: true }));
  } else if (owned.base) report.cleanup.temporaryState = 'kept: the controller did not exit';
  clearTimeout(cleanupTimer);
}

try {
  await within(trial(), OVERALL_MS, 'Overall trial deadline exceeded.');
} catch (error) {
  report.error = redact(error instanceof Error ? error.message : 'failed').slice(0, 400);
} finally {
  await cleanup();
  clearTimeout(overallTimer);
}
const scenarioNames = ['positive', 'lostAnswer', 'staleFirstUse', 'staleNotification', 'freshInitialize', 'startup', 'limiter', 'staleRecovery', 'usedIdle'];
const labelsOf = list => list.map(entry => entry.label).join(',');
report.diagnostics.observed_match = labelsOf(report.diagnostics.checkpoints) === CHECKPOINTS.join(',')
  && report.diagnostics.checkpoints.every(entry => entry.observed_match === true);
// One metric throughout: PSS is either read for every measured process or for none.
const measured = report.memory.checkpoints.flatMap(entry => entry.processes);
report.memory.pssAvailable = measured.length > 0 && measured.every(entry => isCount(entry.pssKiB));
report.memory.observed_match = labelsOf(report.memory.checkpoints) === CHECKPOINTS.join(',')
  && report.memory.checkpoints.every(entry => entry.observed_match === true)
  && (report.memory.pssAvailable || measured.every(entry => entry.pssKiB === null));
const passed = !report.error && scenarioNames.every(name => report.scenarios[name]?.observed_match === true) && report.effects?.observed_match === true
  && report.diagnostics.observed_match === true && report.memory.observed_match === true
  && report.proxyProcesses?.stderrLeak === false && Object.values(report.cleanup).every(value => value === 'passed')
  && ['directClients', 'proxies', 'relays', 'controller', 'leakScan', 'temporaryState'].every(name => report.cleanup[name] === 'passed');
report.result = passed ? 'passed' : 'failed';
report.elapsedMs = now();
let serialized = JSON.stringify(report, null, 2) + '\n';
if (leaks(serialized)) { serialized = JSON.stringify({ schemaVersion: report.schemaVersion, trial: report.trial, result: 'failed', error: 'The report contained a secret and was withheld.' }, null, 2) + '\n'; report.result = 'failed'; }
await mkdir(resolve(reportPath, '..'), { recursive: true });
await writeFile(reportPath, serialized, { mode: 0o600 });
for (const name of scenarioNames) if (report.scenarios[name]) log(`  ${name}: ${Object.entries(report.scenarios[name].checks).map(([key, value]) => `${key}=${value}`).join(' ')}`);
for (const entry of report.diagnostics.checkpoints) if (!entry.observed_match) log(`  diagnostics ${entry.label}: ${Object.entries(entry.checks).filter(([, value]) => !value).map(([key]) => key).join(' ')}`);
for (const entry of report.memory.checkpoints) if (!entry.observed_match) log(`  memory ${entry.label}: ${Object.entries(entry.checks).filter(([, value]) => !value).map(([key]) => key).join(' ')}`);
if (report.error) log(`  error: ${report.error}`);
log(`Coordination proxy trial ${report.result} in ${report.elapsedMs} ms; report ${reportPath}`);
clearTimeout(backstop);
process.exitCode = report.result === 'passed' ? 0 : 1;
