import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// The benchmark runs on import and needs a built controller and the pinned proxy, so its probes are held here by its
// source. `pnpm bench:mcp-resources` remains the measurement; this file only keeps it off retired paths.
const source = await readFile(new URL('./mcp-resource-benchmark.mjs', import.meta.url), 'utf8');

test('the long wait is project_wait on /mcp/operations, never the retired project target of the legacy wait', () => {
  assert.doesNotMatch(source, /wait_for_status_change/);
  assert.match(source, /\/mcp\/operations/);
  const waits = [...source.matchAll(/callTool\(\{ name: 'project_wait', arguments: \{ projectId, cursor: ([^,]+),/g)].map(match => match[1]);
  assert.deepEqual(waits, ["'measurement-seed'", 'seeded.cursor'], 'One seed and one long wait, the long one on the seed cursor.');
  assert.equal(source.match(/operations\.c\.callTool\(\{ name: 'project_wait'/g)?.length, 2, 'Both waits use the operations session.');
  assert.doesNotMatch(source, /ipc\(ownedClient, 'call', \{ name: 'project_wait'/, 'The legacy fixture client never calls project_wait.');
  assert.match(source, /const projectId = created\.project\.projectId, registrationId = created\.registration\.registrationId;/);
  assert.match(source, /operations\.t\.terminateSession\(\); await operations\.c\.close\(\);/);
});

test('the crashed child owns a separate claim session and explicitly starts the fixture', () => {
  assert.doesNotMatch(source, /claim_project|start_project|\.reservation\b/);
  const calls = [...source.matchAll(/ipc\(ownedClient, 'operation', \{ name: '([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(calls, ['test_run_enqueue', 'test_run_read', 'claim_acquire', 'runtime_start']);
  assert.match(source, /name: 'claim_acquire'.*ttlSeconds: 30/);
  assert.match(source, /\[operationsEndpoint, claimSession\]/);
  assert.match(source, /await relation\(\) === 'none'/);
});

test('the finite job runs through the test-run operations, never the retired test tools of /mcp', () => {
  assert.doesNotMatch(source, /'(run_test|get_test_run\w*|cancel_test_run|list_test_runs|get_test_metrics|compare_test_runs|get_test_queue)'/);
  assert.match(source, /name: 'test_run_enqueue', arguments: \{ registrationId, worktreePath: repo, presetId: 'node:test', idempotencyKey: 'accepted-job' \}/);
  assert.match(source, /observer\.c\.callTool\(\{ name: 'test_run_read', arguments: \{ runId: run\.runId \} \}\)/, 'Another session reads the finished job.');
});

test('the reconnected session is probed with the one tool /mcp still offers', () => {
  assert.match(source, /assert\.deepEqual\(reconnected\.tools\.map\(tool => tool\.name\), \['dev_vault'\]/);
});

test('the report names its probes under schema version 4', () => {
  assert.match(source, /const report = \{ schemaVersion: 4, probes: \{ reconnect: 'tools\/list on \/mcp', waitSession: '[^']*\/mcp\/operations[^']*', waitCursor: 'project_wait seed[^']*', longWait: `project_wait \$\{LONG_WAIT_MS\} ms timeout[^`]*`, runtimeAfterCallerLoss: /);
  assert.match(source, /const LONG_WAIT_MS = 20000, SEED_WAIT_MS = 1000;/);
});

test('diagnostics and capacity are system operations, never the retired socket command or /mcp tool', () => {
  // The quoted name is the retired socket command; the module of the same name is measured in this process.
  assert.doesNotMatch(source, /get_server_capacity|(['"`])mcp-diagnostics\1/);
  assert.match(source, /\/api\/operations\/diagnostics\.mcp`, \{ method: 'POST'/);
  assert.match(source, /stateRead = await direct\(operationsEndpoint/);
  assert.match(source, /stateRead\.c\.callTool\(\{ name: 'capacity_detail_read', arguments: \{\} \}\)/);
});

test('owned children get an allowlisted environment with private paths', () => {
  assert.doesNotMatch(source, /\.\.\.process\.env/);
  for (const name of ['HOME: home', 'TMPDIR: scratch', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'WORKTREE_CONTROL_DATA_DIR: data', 'WORKTREE_CONTROL_STATE_DIR: state']) {
    assert(source.includes(name), `Missing ${name}.`);
  }
  assert.match(source, /'git', args, \{ cwd: repo, env \}/);
});
