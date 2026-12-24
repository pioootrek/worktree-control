#!/usr/bin/env node
// Finite isolated measurement. Never reads the installed controller's state or selects foreign PIDs.
// Every owned child gets a clean environment: no inherited product variable, token, server URL, key file or XDG path.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir, cpus, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpDiagnostics } from '../src/server/mcp-diagnostics.ts';
import { cleanupResourceFixture } from './mcp-resource-cleanup.mjs';
const exec = promisify(execFile), root = resolve(import.meta.dirname, '..');
const cli = join(root, 'dist/cli/index.js');
const reportPath = process.argv[2] ?? join(root, 'test-results/mcp-resources.json');
const runs = Number(process.argv[3] ?? 3);
const proxyEntry = process.argv[4];
assert(proxyEntry, 'Usage: pnpm bench:mcp-resources REPORT RUNS /path/to/mcp-remote/dist/proxy.js');
const proxyPackage = JSON.parse(await readFile(resolve(dirname(proxyEntry), '../package.json'), 'utf8'));
assert.equal(proxyPackage.name, 'mcp-remote'); assert.equal(proxyPackage.version, '0.8.2');
const proxyEntrySha256 = createHash('sha256').update(await readFile(proxyEntry)).digest('hex');
assert(Number.isInteger(runs) && runs >= 1 && runs <= 3, 'Use 1–3 finite runs.');
assert.equal(process.platform, 'linux');
const hz = Number((await exec('getconf', ['CLK_TCK'])).stdout.trim());
const pageSize = Number((await exec('getconf', ['PAGESIZE'])).stdout.trim());
// The wait's bounds: PROJECT_WAIT_MAX_MS of src/shared/contracts/project-wait.ts, written out because that contract's
// importers are an exact inventory (src/server/modules/operations/unmounted.test.ts).
const LONG_WAIT_MS = 20000, SEED_WAIT_MS = 1000;
/** Private values of the current run: they may reach no snapshot and no report. */
const secrets = new Set();
const report = { schemaVersion: 4, probes: { reconnect: 'tools/list on /mcp', waitSession: 'separate SDK session on /mcp/operations, closed by DELETE', waitCursor: 'project_wait seed with an unissued cursor', longWait: `project_wait ${LONG_WAIT_MS} ms timeout on the seed cursor, same session`, runtimeAfterCallerLoss: 'capacity_detail_read holder phase', diagnostics: 'POST /api/operations/diagnostics.mcp' }, startedAt: new Date().toISOString(), sourceCommit: (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim(),
  node: process.version, kernel: release(), cpuModel: cpus()[0]?.model, cpuCount: cpus().length, proxyVersion: proxyPackage.version, proxyEntrySha256, buildFingerprint: (await readFile(join(root, 'dist/build-source.sha256'), 'utf8')).trim(), cliSha256: createHash('sha256').update(await readFile(cli)).digest('hex'), benchmarkSha256: createHash('sha256').update(await readFile(import.meta.filename)).digest('hex'), hz, pageSize, runs: [], cleanup: 'pending' };
async function port() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
async function wait(read, label, ms = 15000) { const until = Date.now() + ms; while (Date.now() < until) { const r = await read(); if (r) return r; await delay(50); } throw new Error(`Timed out: ${label}`); }
async function processSample(pid) {
  const raw = await readFile(`/proc/${pid}/stat`, 'utf8'), fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  return { at: performance.now(), cpuTicks: Number(fields[11]) + Number(fields[12]), rssBytes: Number(fields[21]) * pageSize, startTicks: fields[19] };
}
async function measure(pid, seconds = 3, each = async () => {}) {
  const samples = [await processSample(pid)];
  for (let i = 0; i < seconds; i++) { await each(); await delay(1000); samples.push(await processSample(pid)); }
  const a = samples[0], b = samples.at(-1);
  assert.equal(a.startTicks, b.startTicks, 'Owned process identity changed.');
  return { samples, rssBytes: samples.map(s => s.rssBytes), cpuPercent: (b.cpuTicks - a.cpuTicks) / hz / ((b.at - a.at) / 1000) * 100, seconds: (b.at - a.at) / 1000 };
}
function launch(args, env) { assert(env && typeof env === 'object', 'Owned children take an explicit environment.'); const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }); child.stdout.resume(); child.stderr.resume(); return child; }
async function stop(child, signal = 'SIGTERM') { if (child.exitCode !== null || child.signalCode !== null) throw new Error("Owned fixture exited before its requested stop; measurement failed."); child.kill(signal); await wait(() => child.exitCode !== null || child.signalCode !== null, 'owned child exit'); if (signal === 'SIGTERM') assert.equal(child.exitCode, 0, 'Fixture shutdown failed.'); }
let sequence = 0;
function loopSample(child) { const id = ++sequence; return new Promise((accept, reject) => { const timer = setTimeout(() => { child.off('message', listener); reject(new Error('Event loop probe timeout')); }, 3000); const listener = msg => { if (msg.id === id) { clearTimeout(timer); child.off('message', listener); accept(msg.eventLoop); } }; child.on('message', listener); child.send({ id, kind: 'mcp-resource-sample' }); }); }
function ipc(child, command, args) { const id = ++sequence; return new Promise((accept, reject) => { const timer = setTimeout(() => end(new Error('Fixture IPC timeout.')), 25000); const onmessage = msg => { if (msg.id === id) end(msg.error ? new Error(msg.error) : null, msg.result); }; const end = (error, value) => { clearTimeout(timer); child.off('message', onmessage); if (error) reject(error); else accept(value); }; child.on('message', onmessage); child.send({ id, command, args }); }); }
const structured = result => { assert(!result.isError && result.structuredContent && typeof result.structuredContent === 'object', 'Operation returned an error.'); return result.structuredContent; };
const keep = secret => { assert(typeof secret === 'string' && secret.length > 0, 'Missing private value.'); secrets.add(secret); return secret; };
async function run(number) {
  const base = await mkdtemp(join(tmpdir(), 'wts-mcp-resources-')), data = join(base, 'data'), state = join(base, 'state'), repo = join(base, 'fixture');
  const home = join(base, 'home'), scratch = join(base, 'tmp');
  // Allowlisted, never a spread of the parent's environment. The database, its attachments and its security fence (witness and restore
  // markers) live under `data`; the socket, lock and logs under `state`; no key file is configured. HOME and XDG keep
  // git, npm and the proxy away from the account's configuration; npm makes no update request.
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, TMPDIR: scratch,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'), XDG_CACHE_HOME: join(home, '.cache'),
    npm_config_update_notifier: 'false', WORKTREE_CONTROL_DATA_DIR: data, WORKTREE_CONTROL_STATE_DIR: state };
  let token, p, m, app, endpoint, operationsEndpoint;
  const result = { number, scenarios: [], cleanup: 'pending' }; report.runs.push(result);
  let controller, ownedClient, proxy, proxyClient; const directClients = [];
  async function diag() {
    const response = await fetch(`http://127.0.0.1:${p}/api/operations/diagnostics.mcp`, { method: 'POST', body: '{}',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, 'The diagnostic read failed.');
    return response.json();
  }

  async function direct(url = endpoint, name = 'measurement') { const t = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }); const c = new Client({ name, version: '1' }); await c.connect(t); directClients.push({ c, t }); return { c, t }; }
  /** The shared logical MCP budget (legacy leases and /mcp/operations rows), as the diagnostic read reports it. */
  async function budget() { const reported = (await diag()).mcp?.coordination; assert(reported && typeof reported.live === 'number', 'The diagnostic read does not report the shared MCP budget.'); return reported; }
  async function point(name, extra = {}) { const snapshot = await diag(), text = JSON.stringify(snapshot); assert(![...secrets].some(secret => text.includes(secret)), 'A snapshot carries a private value.'); result.scenarios.push({ name, snapshot, controller: { ...await measure(controller.pid), eventLoop: await loopSample(controller) }, ...extra }); console.log(`Run ${number}: ${name}`); return snapshot; }
  try {
    await mkdir(repo); for (const directory of [data, state, home, scratch]) await mkdir(directory, { mode: 0o700 });
    p = await port(); m = await port(); app = await port(); endpoint = new URL(`http://127.0.0.1:${m}/mcp`); operationsEndpoint = new URL(`http://127.0.0.1:${m}/mcp/operations`);
    token = keep(JSON.parse((await exec(process.execPath, [cli, 'auth', 'token', 'generate'], { env })).stdout).token);
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.mjs', test: 'node -e "setTimeout(()=>{},5000)"' } }));
    await writeFile(join(repo, 'server.mjs'), 'import {createServer} from "node:http"; createServer((q,s)=>s.end("ok")).listen(Number(process.env.PORT),"127.0.0.1");');
    for (const args of [['init', '-b', 'main'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']]) await exec('git', args, { cwd: repo, env });
    controller = launch(['--import', join(root, 'scripts/mcp-resource-probe.mjs'), cli, 'start', '--service-mode', '--host', '127.0.0.1', '--port', String(p), '--mcp-port', String(m), '--no-open', '--web-root', join(root, 'out'), '--browse-root', base], env);
    await wait(async () => { try { await diag(); return true; } catch { return false; } }, 'isolated admin listener');
    // Claims and runtime calls take the registration ID. Project reads and waits take its parent project ID.
    const created = JSON.parse((await exec(process.execPath, [cli, 'projects', 'create', '--name', 'owned fixture', '--repository', repo, '--port', String(app), '--preset', 'node'], { env })).stdout);
    assert(created.registration?.projectId === created.project?.projectId && created.registration.port === app
      && created.registration.registrationId !== created.project.projectId, 'projects create did not answer the fixture registration.');
    const projectId = created.project.projectId, registrationId = created.registration.registrationId;
    await delay(3000); await point('baseline');
    for (let i = 0; i < 3; i++) {
      const { c, t } = await direct(); await c.listTools(); await point(`connect-${i + 1}`);
      const start = performance.now(); await t.terminateSession(); await c.close();
      await wait(async () => (await diag()).mcp.logicalSessions === 0, 'DELETE cleanup');
      await point(`delete-${i + 1}`, { cleanupMs: performance.now() - start });
    }
    ownedClient = launch([join(root, 'scripts/mcp-fixture-client.mjs')], { ...env, MCP_FIXTURE_ENDPOINT: endpoint.href, MCP_FIXTURE_TOKEN: token });
    const sessionId = keep(await new Promise((accept, reject) => { const timer = setTimeout(() => reject(new Error('Fixture initialize timeout')), 15000); ownedClient.on('message', msg => { if (msg.ready) { clearTimeout(timer); accept(msg.sessionId); } }); }));
    const clientResource = await measure(ownedClient.pid);
    await point('owned-client-connected', { client: clientResource });
    await ipc(ownedClient, 'disconnect'); await wait(async () => (await diag()).mcp.openResponses === 0, 'transport disconnect');
    await point('transport-disconnected'); await delay(1000); await ipc(ownedClient, 'reconnect'); await point('transport-reconnected');
    // /mcp keeps dev_vault alone until D3-9, so the reconnected session is probed with its tool list.
    const reconnected = await ipc(ownedClient, 'list');
    assert.deepEqual(reconnected.tools.map(tool => tool.name), ['dev_vault'], 'The reconnected session lists its tools.');
    // The original /mcp has no wait (D3-3c, D3-7), so project sampling uses project_wait on /mcp/operations,
    // in a separate SDK session of the same installation credential. A cursor binds to its session, so the seed and the
    // long wait share one. A cursor never issued answers at once as a change with a fresh cursor and the first compact
    // status page; nothing changes the fixture project afterwards, so the long wait ends by timeout with that cursor.
    const budgetBefore = await budget();
    const operations = await direct(operationsEndpoint, 'measurement-operations'); keep(operations.t.sessionId);
    await wait(async () => (await budget()).live === budgetBefore.live + 1, 'operations session admission');
    const seeded = structured(await operations.c.callTool({ name: 'project_wait', arguments: { projectId, cursor: 'measurement-seed', timeoutMs: SEED_WAIT_MS } }));
    assert(seeded.changed === true && seeded.projectId === projectId && typeof seeded.cursor === 'string' && seeded.cursor !== 'measurement-seed'
      && typeof seeded.epoch === 'string' && Number.isInteger(seeded.retryAfterMs), 'The seed wait does not answer a change with a fresh cursor.');
    assert(seeded.status?.compact === true && seeded.status.projectId === projectId && seeded.status.registrationsTruncated === false
      && seeded.status.registrations.length === 1 && seeded.status.registrations[0].registrationId === registrationId, 'The seed wait does not carry the fixture project\'s compact status.');
    const start = performance.now(); let settled = false;
    const long = operations.c.callTool({ name: 'project_wait', arguments: { projectId, cursor: seeded.cursor, timeoutMs: LONG_WAIT_MS } });
    long.then(() => { settled = true; }, () => { settled = true; });
    // A project wait holds one pool slot and one target; the shared sampler runs while it waits.
    await wait(async () => {
      if (settled) throw new Error('The long project wait settled before its waiter was observed.');
      const { statusWaits } = await diag(); return statusWaits.waiters === 1 && statusWaits.targets === 1;
    }, 'long project waiter admission');
    await point('long-operation'); const timedOut = structured(await long); const durationMs = performance.now() - start;
    assert(timedOut.changed === false && !('status' in timedOut) && timedOut.projectId === projectId && timedOut.cursor === seeded.cursor
      && timedOut.epoch === seeded.epoch && Number.isInteger(timedOut.retryAfterMs), 'The long wait does not time out with the seed cursor.');
    assert(durationMs >= LONG_WAIT_MS - 250 && durationMs < LONG_WAIT_MS + 10000, 'The long wait did not last its timeout.');
    await wait(async () => { const { statusWaits } = await diag(); return statusWaits.waiters === 0 && statusWaits.targets === 0 && statusWaits.samplerTimers === 0; }, 'project waiter release');
    await point('long-operation-complete', { durationMs, wait: { probe: 'project_wait', seedChanged: true, timeoutChanged: false, retryAfterMs: timedOut.retryAfterMs } });
    // Delete only the measurement's own operations session, then close its client.
    const closedAt = performance.now(); await operations.t.terminateSession(); await operations.c.close();
    assert.equal(operations.t.sessionId, undefined, 'The operations session was not terminated.');
    await wait(async () => { const now = await budget(); return now.live === budgetBefore.live && now.pending === budgetBefore.pending && now.draining === budgetBefore.draining; }, 'operations DELETE cleanup');
    await point('operations-session-deleted', { cleanupMs: performance.now() - closedAt });
    // The unclaimed job starts before its session claims the slot: a live claim blocks the dispatch of an unclaimed run.
    const claimSession = keep(await ipc(ownedClient, 'open-operations'));
    const run = structured(await ipc(ownedClient, 'operation', { name: 'test_run_enqueue', arguments: { registrationId, worktreePath: repo, presetId: 'node:test', idempotencyKey: 'accepted-job' } }));
    await wait(async () => {
      const job = structured(await ipc(ownedClient, 'operation', { name: 'test_run_read', arguments: { runId: run.runId, compact: true } }));
      return job.phase === 'running' || job.phase === 'passed';
    }, 'fixture test dispatch');
    const claim = structured(await ipc(ownedClient, 'operation', { name: 'claim_acquire', arguments: { registrationId, worktreePath: repo, reason: 'owned resource measurement', idempotencyKey: 'measurement-claim', ttlSeconds: 30 } }));
    keep(claim.claimId);
    const started = structured(await ipc(ownedClient, 'operation', { name: 'runtime_start', arguments: { registrationId, worktreePath: repo, idempotencyKey: 'measurement-start' } }));
    assert(started.outcome === 'completed' && started.runtime.phase === 'running', 'Explicit fixture start failed.');
    await point('claim-before-crash'); const crashedAt = performance.now(); await stop(ownedClient, 'SIGKILL'); ownedClient = undefined;
    await delay(12000); await point('crash-after-renewal', { sinceCrashMs: performance.now() - crashedAt, client: { exited: true, rssBytes: 0 } });
    await delay(20000); await point('crash-after-original-ttl', { sinceCrashMs: performance.now() - crashedAt });
    const observer = await direct(operationsEndpoint, 'measurement-observer'); keep(observer.t.sessionId);
    const relation = async () => {
      const status = structured(await observer.c.callTool({ name: 'project_status', arguments: { projectId, compact: true } }));
      return status.registrations.find(row => row.registrationId === registrationId).claim;
    };
    assert(Date.now() > Date.parse(claim.expiresAt) && await relation() === 'other', 'The claim did not renew after caller loss.');
    // DELETE ends renewal. The slot stays held until the last recorded expiry.
    const deletedAt = performance.now();
    for (const [url, handle] of [[operationsEndpoint, claimSession], [endpoint, sessionId]]) {
      const deleted = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': handle } });
      assert.equal(deleted.status, 200);
    }
    assert.equal(await relation(), 'other', 'Closing a session must not release its claim.');
    await wait(async () => { await delay(500); return await relation() === 'none'; }, 'claim expiry after DELETE', 35000);
    const availabilityMs = performance.now() - deletedAt;
    // The job outlived the session that enqueued it, so another session of the same installation reads its result.
    const test = structured(await observer.c.callTool({ name: 'test_run_read', arguments: { runId: run.runId } }));
    await observer.t.terminateSession(); await observer.c.close();
    const stateRead = await direct(operationsEndpoint, 'measurement-capacity'); keep(stateRead.t.sessionId);
    // The server's survival is read from its capacity slot (capacity_detail_read), which its caller's loss leaves alone.
    const capacity = structured(await stateRead.c.callTool({ name: 'capacity_detail_read', arguments: {} }));
    const holder = capacity.holders.find(entry => entry.registrationId === registrationId);
    assert.equal(holder?.phase, 'running', 'The fixture server still holds its capacity slot.'); assert.equal(test.phase, 'passed');
    await stateRead.t.terminateSession(); await stateRead.c.close();
    await point('lease-available-server-and-test-preserved', { availabilityMs, runtime: holder.phase, runtimeSource: 'capacity_detail_read holder', test: test.phase });
    proxy = new StdioClientTransport({ command: process.execPath, args: [proxyEntry, endpoint.href, '--allow-http', '--transport', 'http-only', '--header', 'Authorization:${MCP_RESOURCE_HEADER}'], env: { ...env, MCP_RESOURCE_HEADER: `Bearer ${token}`, MCP_REMOTE_CONFIG_DIR: join(base, 'proxy-auth') }, stderr: 'pipe' });
    proxy.stderr?.resume(); proxyClient = new Client({ name: 'owned-proxy-client', version: '1' }); await proxyClient.connect(proxy); await proxyClient.listTools();
    await point('proxy-connected', { proxy: await measure(proxy.pid) });
    const proxyPid = proxy.pid, proxyIdentity = (await processSample(proxyPid)).startTicks;
    await proxyClient.close(); proxyClient = undefined;
    await wait(async () => { try { return (await processSample(proxyPid)).startTicks !== proxyIdentity; } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return true; throw error; } }, 'owned proxy exit');
    await point('proxy-closed', { proxy: { exited: true, rssBytes: 0 } });
    result.idle = await measure(controller.pid, 5);
    result.polled = await measure(controller.pid, 5, diag);
    await stop(controller); controller = undefined; result.cleanup = 'owned controller and clients exited; temporary state removed';
  } finally {
    await cleanupResourceFixture({
      controller,
      cleanupClients: async () => {
        for (const { c } of directClients) await c.close().catch(() => {});
        await proxyClient?.close().catch(() => {});
        if (ownedClient) await stop(ownedClient, 'SIGKILL');
      },
      stopController: stop,
      removeState: () => rm(base, { recursive: true, force: true }),
    });
  }
}
try {
  for (let i = 1; i <= runs; i++) await run(i);
  // Bounded microbenchmark isolates added observation/read cost, not SDK/network cost.
  const d = new McpDiagnostics(), entries = Array.from({ length: 32 }, () => d.create()); entries.forEach(s => d.initialize(s));
  const start = performance.now(), cpu = process.cpuUsage();
  for (let i = 0; i < 10000; i++) { const s = entries[i % 32]; d.clientMessage(s, true); d.change(s, 'operations', 1); d.change(s, 'operations', -1); }
  const eventsMs = performance.now() - start, eventsCpu = process.cpuUsage(cpu);
  const readStart = performance.now(); let bytes = 0;
  for (let i = 0; i < 1000; i++) bytes = Buffer.byteLength(JSON.stringify(d.snapshot()));
  report.overhead = { events: 10000, eventsMs, eventsCpuMicros: eventsCpu.user + eventsCpu.system, reads: 1000, readAndSerializeMs: performance.now() - readStart, sampled32SessionResponseBytes: bytes };
  report.cleanup = 'passed'; report.result = 'passed';
} catch (error) { report.result = 'failed'; report.error = error.message; process.exitCode = 1; }
// The last guard: a report that would carry a token or session handle is withheld.
let serialized = JSON.stringify(report, null, 2) + '\n';
if ([...secrets].some(secret => serialized.includes(secret))) {
  report.result = 'failed'; process.exitCode = 1;
  serialized = JSON.stringify({ schemaVersion: report.schemaVersion, result: 'failed', error: 'Report withheld: it carried a private value.' }, null, 2) + '\n';
}
await mkdir(resolve(reportPath, '..'), { recursive: true }); await writeFile(reportPath, serialized);
console.log(`Measurement ${report.result}; report ${reportPath}`);
