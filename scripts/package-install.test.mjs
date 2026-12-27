import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { proveRemovedMcpAddress, removedMcpRequest, verifyInstalledDriver } from "./package-install.mjs";
async function driver(source, check) {
  const root = await mkdtemp(join(tmpdir(), "wts-driver-protocol-"));
  try { const path = join(root, "driver.mjs"); await writeFile(path, source); await check(path, root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
test("bounded explicit driver accepts JSON only after clean process exit", () => driver('console.log(JSON.stringify({evidence:"fixture",cleanup:{ok:true},steps:[{name:"completed"}]}))', async (path, root) => {
  assert.equal((await verifyInstalledDriver(path, root, [], root)).evidence.cleanup.ok, true);
}));
test("driver failure diagnostics preserve safe phase and cleanup without child secrets", () => driver('console.error("wsi_PRIVATE secret/path"); console.log(JSON.stringify({errorCode:"fixture_failed",failureStep:"cleanup",cleanup:{ok:false},steps:[{name:"restore"}],secret:"PRIVATE"})); process.exitCode=1', async (path, root) => {
  await assert.rejects(verifyInstalledDriver(path, root, [], root), error => error.message.includes('"exitCode":1') && error.message.includes('"failureStep":"cleanup"') && error.message.includes('"cleanup":"failed"') && !error.message.includes("PRIVATE") && !error.message.includes("secret/path"));
}));
test("malformed driver output cannot enter public failure diagnostics", () => driver('console.log("wsi_PRIVATE secret/path"); process.exitCode=1', async (path, root) => {
  await assert.rejects(verifyInstalledDriver(path, root, [], root), error => error.message.includes('"outputKind":"invalid-json"') && !error.message.includes("PRIVATE") && !error.message.includes("secret/path"));
}));

test("valid JSON with malformed diagnostic fields stays a bounded failure", () => driver('console.log(JSON.stringify({errorCode:"fixture_failed",failureStep:"wsi_PRIVATE secret/path",steps:{at:"PRIVATE"}})); process.exitCode=1', async (path, root) => {
  await assert.rejects(verifyInstalledDriver(path, root, [], root), error => error.message.includes('"outputKind":"fixture-error"') && error.message.includes('"lastCompletedStep":null') && !error.message.includes("PRIVATE") && !error.message.includes("secret/path"));
}));

test("reports the real HTTPS recovery failure phase without losing its case", () => driver('console.log(JSON.stringify({errorCode:"fixture_failed",failureStep:"source-deleted-HTTPS-restore-with-installed-runtime",steps:[{name:"delete-original-installations-and-local-copies"}],cleanup:{ok:true}})); process.exitCode=1', async (path, root) => {
  await assert.rejects(verifyInstalledDriver(path, root, [], root), error => error.message.includes('"failureStep":"source-deleted-HTTPS-restore-with-installed-runtime"') && error.message.includes('"cleanup":"clean"'));
}));

const REMOVED = { jsonrpc: "2.0", error: { code: -32000, message: "The MCP address /mcp was removed. Add /operations to its end: /mcp/operations on the same host and port." }, id: null };
async function removedAddress(answer, check) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push([request.method, request.url, request.headers.authorization ?? null]);
    const { status = 410, headers = {}, body = REMOVED } = answer(request);
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }).end(JSON.stringify(body));
  });
  await new Promise(accept => server.listen(0, "127.0.0.1", accept));
  try { await check(`http://127.0.0.1:${server.address().port}`, seen); }
  finally { server.closeAllConnections(); await new Promise(accept => server.close(accept)); }
}
test("the removed MCP address is probed with every method, credential and spelling", () => removedAddress(() => ({}), async (listener, seen) => {
  assert.equal(await proveRemovedMcpAddress(listener, [null, "fixture"]), 8);
  assert.deepEqual(seen, [...[null, "Bearer fixture"].flatMap(credential => ["GET", "POST", "DELETE"].map(method => [method, "/mcp", credential])),
    ["POST", "/mcp/", null], ["POST", "/mcp?session=1", null]]);
}));
test("an answer that depends on the credential, challenges or opens a session is no removed address", async () => {
  for (const wrong of [{ status: 401 }, { status: 404 }, { body: { ...REMOVED, id: 1 } }, { headers: { "Mcp-Session-Id": "fixture" } }, { headers: { "WWW-Authenticate": "Bearer" } }]) {
    await removedAddress(request => request.headers.authorization ? wrong : {}, async listener => {
      await removedMcpRequest(listener);
      await assert.rejects(proveRemovedMcpAddress(listener, [null, "fixture-credential"]), error => /removed MCP address/.test(error.message) && !error.message.includes("fixture-credential"));
    });
  }
});
