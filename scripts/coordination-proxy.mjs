#!/usr/bin/env node
// D1c-2 opt-in proxy trial (`pnpm test:coordination-proxy [REPORT]`). Finite and isolated: one synthetic built
// controller in a temporary directory with a clean allowlisted environment, loopback relays it owns, the pinned
// SDK and the pinned `mcp-remote` 0.8.2 fixture over stdio. It never reads installed controller state, selects no
// foreign process and installs nothing. No ordinary gate runs it: the fixture is provided outside the repository at
// node_modules/.wtc-coordination-proxy. Secrets (the installation token, every coordination handle) stay in memory,
// child environments and request headers; the report and the console carry labels, counts and public reasons only.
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
const HANDLE_PATTERN = /wcs_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[0-9a-f]{64}/;
const TOKEN_PATTERN = /wsi_[0-9a-f-]{36}_[0-9a-f]{64}/;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host', 'content-length']);

const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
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

/** The public shape of a reply: JSON-RPC result or error, or an HTTP envelope's category and reason. */
function outcomeOf(buffer) {
  let reply;
  try { reply = JSON.parse(buffer.toString('utf8')); } catch { return null; }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const text = (value, limit = 80) => typeof value === 'string' ? value.slice(0, limit) : null;
  if (reply.error && typeof reply.error === 'object' && typeof reply.error.code === 'number') {
    return { kind: 'jsonrpc-error', code: reply.error.code, category: text(reply.error.data?.category), reason: text(reply.error.data?.reason) };
  }
  if (Object.prototype.hasOwnProperty.call(reply, 'result')) return { kind: 'result', isError: reply.result?.isError === true };
  const envelope = reply.error && typeof reply.error === 'object' ? reply.error : reply;
  return { kind: 'http-envelope', category: text(envelope.category), reason: text(envelope.reason ?? envelope.code) };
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
 * A bounded loopback relay in front of the controller's MCP listener, one per client so attempts are attributed
 * exactly. It records every HTTP attempt (method, JSON-RPC method, tool, synthetic title, status, public outcome)
 * and, for `Mcp-Session-Id`, only a label of the handle in issue order. Armed for one title, it forwards that
 * thread creation, reads the whole answer and, only when it is a committed success, closes the client's socket
 * without writing a byte.
 */
async function createRelay(label, upstreamPort) {
  const attempts = [], issued = new Map(), sockets = new Set();
  let armed;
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
    const record = { seq: attempts.length + 1, at: now(), method: request.method, path: (request.url ?? '').slice(0, 160), rpc: null, idType: null,
      tool: null, title: null, handle: labelOf(typeof presented === 'string' ? presented : undefined), status: null, issued: null, outcome: null };
    attempts.push(record);
    try {
      const body = await readAll(request, RELAY_BODY_BYTES);
      let message = null;
      try { message = body.length > 0 ? JSON.parse(body.toString('utf8')) : null; } catch { record.rpc = 'unparsed'; }
      if (Array.isArray(message)) record.rpc = 'batch';
      else if (message && typeof message === 'object') {
        record.rpc = typeof message.method === 'string' ? message.method.slice(0, 64) : 'response';
        record.idType = message.id === undefined ? null : typeof message.id;
        if (message.method === 'tools/call') {
          record.tool = typeof message.params?.name === 'string' ? message.params.name.slice(0, 64) : null;
          const title = message.params?.arguments?.title;
          record.title = typeof title === 'string' && Object.values(TITLES).includes(title) ? title : null;
        }
      }
      const upstream = await forward(request, body);
      record.status = upstream.status;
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
    arm(title) { armed = { title, done: false, discarded: undefined }; },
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
  category: typeof error?.data?.category === 'string' ? error.data.category : null,
  reason: typeof error?.data?.reason === 'string' ? error.data.reason.slice(0, 80) : null,
};
const verdict = checks => ({ checks, observed_match: Object.values(checks).every(Boolean) });

const report = {
  schemaVersion: 1, trial: 'd1c-2-coordination-proxy', startedAt: new Date().toISOString(), result: 'pending',
  node: process.version, platform: process.platform, kernel: release(), firstUseMs: FIRST_USE_MS, idleMarginMs: IDLE_MARGIN_MS,
  proxyFlags: PROXY_FLAGS, scenarios: {}, cleanup: {},
};
const owned = { controller: undefined, controllerIdentity: undefined, proxies: [], clients: [], relays: [], base: undefined };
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

async function startProxy(name, relay, proxy, base, token) {
  const configDirectory = join(base, 'proxy', name);
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: base, stderr: 'pipe',
    args: [proxy.entry, relay.url, ...PROXY_FLAGS, '--header', `Authorization:\${${PROXY_HEADER_ENV}}`],
    env: isolatedEnv(base, { MCP_REMOTE_CONFIG_DIR: configDirectory, [PROXY_HEADER_ENV]: `Bearer ${token}` }),
  });
  const stderr = bounded();
  transport.stderr?.on('data', stderr.add);
  const client = new Client({ name: `coordination-proxy-${name}`, version: '1' });
  const entry = { name, client, transport, stderr, pid: undefined, identity: undefined };
  owned.proxies.push(entry);
  await within(client.connect(transport), 30_000, `The ${name} proxy did not initialize.`);
  entry.pid = transport.pid; entry.identity = await startTicks(entry.pid);
  return entry;
}

async function trial() {
  check(process.platform === 'linux', 'The trial reads Linux process identities.');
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
    try { return (await api('/api/knowledge', { operation: 'projects', input: {} })).status === 200; } catch { return false; }
  }, 30_000, 'The synthetic controller did not become ready.');
  const created = await api('/api/identity/admin', { action: 'create-knowledge-project', name: 'Coordination proxy fixture' });
  const projectId = created.value?.project?.id;
  check(created.status === 200 && typeof projectId === 'string', 'The synthetic Knowledge project was not created.');
  const titles = async () => {
    const listed = await api('/api/knowledge', { operation: 'threads', input: { projectId, limit: 100 } });
    check(listed.status === 200 && Array.isArray(listed.value?.items), 'The synthetic thread listing failed.');
    return listed.value.items.map(item => item.title);
  };
  const effects = list => Object.fromEntries(Object.entries(TITLES).map(([key, title]) => [key, list.filter(item => item === title).length]));
  const baseline = await titles();
  check(baseline.length === 0, 'The synthetic Knowledge project is not empty.');
  log(`Synthetic controller ready at ${now()} ms; Knowledge project empty.`);
  const createThread = (client, title) => client.callTool({ name: 'knowledge_create_thread', arguments: { projectId, title, body: `Synthetic ${title}.` } });

  // Stale first use: initialize and discovery now, then nothing on that session for more than 120 s.
  const staleRelay = await createRelay('stale', mcpPort); owned.relays.push(staleRelay);
  const stale = await startProxy('stale', staleRelay, proxy, base, token);
  const staleTools = (await within(stale.client.listTools(), 15_000, 'Stale discovery timed out.')).tools.map(tool => tool.name);
  const staleList = staleRelay.attempts.find(entry => entry.rpc === 'tools/list');
  check(staleList && staleList.handle !== null && staleList.handle !== 'unknown', 'Discovery did not present an issued handle.');
  const staleIssuedAt = staleRelay.issuedAt(staleList.handle);
  log(`Stale session issued; discovery listed ${staleTools.length} tools; idle until ${staleIssuedAt + FIRST_USE_MS + IDLE_MARGIN_MS} ms.`);

  // Genuine proxy success, while the stale session idles.
  const positiveRelay = await createRelay('positive', mcpPort); owned.relays.push(positiveRelay);
  const positive = await startProxy('positive', positiveRelay, proxy, base, token);
  const positiveTools = (await within(positive.client.listTools(), 15_000, 'Positive discovery timed out.')).tools.map(tool => tool.name);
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
  const lostRelay = await createRelay('lost', mcpPort); owned.relays.push(lostRelay);
  const lost = await startProxy('lost', lostRelay, proxy, base, token);
  await within(lost.client.listTools(), 15_000, 'Lost-answer discovery timed out.');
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
    const exits = [];
    for (const entry of owned.proxies) {
      // A proxy whose initialize failed still has a child: take its identity before the transport forgets the PID.
      if (!entry.identity && entry.transport.pid) { entry.pid = entry.transport.pid; entry.identity = await startTicks(entry.pid); }
      await entry.client.close().catch(() => undefined);
      if (entry.pid && entry.identity) {
        let exited = await poll(() => exitedOwned(entry.pid, entry.identity), 10_000, 'proxy exit', bound).catch(() => false);
        if (!exited && sameProcessSync(entry.pid, entry.identity)) {
          try { process.kill(entry.pid, 'SIGKILL'); } catch { /* Already gone. */ }
          exited = await poll(() => exitedOwned(entry.pid, entry.identity), 5_000, 'proxy kill', bound).catch(() => false);
        }
        exits.push(exited);
      }
    }
    report.proxyProcesses = { started: owned.proxies.length, confirmedExited: exits.filter(Boolean).length,
      stderrBytes: owned.proxies.map(entry => entry.stderr.total), stderrLeak: owned.proxies.some(entry => leaks(entry.stderr.text())) };
    check(exits.every(Boolean), 'An owned proxy process did not exit.');
  });
  // Recorded after every proxy closed: a proxy's own DELETE on close, if any, is counted here.
  report.proxyCloseDeletes = Object.fromEntries(owned.relays.map(relay => [relay.label, relay.attempts.filter(entry => entry.method === 'DELETE').length]));
  await step('relays', async () => { for (const relay of owned.relays) await relay.close(); });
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
const scenarioNames = ['positive', 'lostAnswer', 'staleFirstUse', 'freshInitialize'];
const passed = !report.error && scenarioNames.every(name => report.scenarios[name]?.observed_match === true) && report.effects?.observed_match === true
  && report.proxyProcesses?.stderrLeak === false && Object.values(report.cleanup).every(value => value === 'passed')
  && ['directClients', 'proxies', 'relays', 'controller', 'leakScan', 'temporaryState'].every(name => report.cleanup[name] === 'passed');
report.result = passed ? 'passed' : 'failed';
report.elapsedMs = now();
let serialized = JSON.stringify(report, null, 2) + '\n';
if (leaks(serialized)) { serialized = JSON.stringify({ schemaVersion: 1, trial: report.trial, result: 'failed', error: 'The report contained a secret and was withheld.' }, null, 2) + '\n'; report.result = 'failed'; }
await mkdir(resolve(reportPath, '..'), { recursive: true });
await writeFile(reportPath, serialized, { mode: 0o600 });
for (const name of scenarioNames) if (report.scenarios[name]) log(`  ${name}: ${Object.entries(report.scenarios[name].checks).map(([key, value]) => `${key}=${value}`).join(' ')}`);
if (report.error) log(`  error: ${report.error}`);
log(`Coordination proxy trial ${report.result} in ${report.elapsedMs} ms; report ${reportPath}`);
clearTimeout(backstop);
process.exitCode = report.result === 'passed' ? 0 : 1;
