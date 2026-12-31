import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { safeFailure } from "./package-archive-baselines.mjs";
import { client, RUNS, until } from "./package-cutover-seed.mjs";

const refused = (action, message) => assert.rejects(action, error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
});

/** A client of a loopback server that lives as long as the test. */
async function serving(t, listener) {
  const server = createServer(listener);
  await new Promise(accept => server.listen(0, "127.0.0.1", accept));
  t.after(() => new Promise(accept => { server.close(accept); server.closeAllConnections(); }));
  return client(`http://127.0.0.1:${server.address().port}`, "synthetic");
}

test("the seed asks for ten runs over two repositories with three outcomes", () => {
  assert.equal(RUNS.length, 10);
  assert.deepEqual(["alpha", "beta"].map(name => RUNS.filter(run => run.repository === name).length), [5, 5]);
  assert.deepEqual(["passed", "failed", "cancelled"].map(phase => RUNS.filter(run => run.phase === phase).length), [4, 4, 2]);
  // The waiting run is followed by the one that is cancelled while it is queued.
  const waiting = RUNS.findIndex(run => run.script === "test:wait");
  assert.deepEqual([RUNS[waiting].phase, RUNS[waiting + 1].phase, RUNS[waiting + 1].repository], ["cancelled", "cancelled", RUNS[waiting].repository]);
});

test("a request carries the token to loopback, and no answer reaches a message", async t => {
  const seen = [];
  const api = await serving(t, (request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
      seen.push([request.method, request.url, request.headers.authorization, request.headers["content-type"], body]);
      if (request.url === "/moved") { response.writeHead(302, { location: "/ok" }).end(); return; }
      response.writeHead(request.url === "/refused" ? 403 : 200).end(request.url === "/broken" ? "secret" : "{\"ok\":true}");
    });
  });
  assert.deepEqual(await api("probe", "GET", "/ok", 200), { ok: true });
  assert.deepEqual(await api("probe", "POST", "/ok", 200, { a: 1 }), { ok: true });
  assert.deepEqual(seen, [["GET", "/ok", "Bearer synthetic", undefined, ""], ["POST", "/ok", "Bearer synthetic", "application/json", "{\"a\":1}"]]);
  await refused(api("probe", "GET", "/refused", 200), "hop seed probe was refused");
  await refused(api("probe", "GET", "/broken", 200), "hop seed probe returned no JSON");
  await refused(api("probe", "GET", "/moved", 200), "hop seed probe got no answer");
});

test("an answer is bounded by its bytes while it arrives", async t => {
  const limit = 4 * 1024 * 1024, character = "\u017c", bytes = Buffer.byteLength(character);
  // A JSON string of exactly the limit. It has about half as many UTF-16 code units, and so has everything below.
  const exact = `"${character.repeat((limit - 2) / bytes)}"`;
  assert.equal(Buffer.byteLength(exact), limit);
  let closed;
  const api = await serving(t, (request, response) => {
    if (request.url === "/exact") response.end(exact);
    else if (request.url === "/over") response.end(`${exact} `);
    // Never ends and declares no length: only a client that stops at the limit and cancels gets past it.
    else { closed = once(response, "close"); response.write(`${exact} `); }
  });
  assert.equal((await api("probe", "GET", "/exact", 200)).length, (limit - 2) / bytes);
  await refused(api("probe", "GET", "/over", 200), "hop seed probe answered too much");
  await refused(api("probe", "GET", "/endless", 200), "hop seed probe answered too much");
  await closed;
});

test("characters split between chunks arrive whole", async t => {
  const value = { text: "\u017c \u20ac \u{1f469}" };
  const api = await serving(t, (_, response) => {
    // Each write is a chunk of its own, so every character above is split.
    for (const byte of Buffer.from(JSON.stringify(value))) response.write(Buffer.of(byte));
    response.end();
  });
  assert.deepEqual(await api("probe", "GET", "/split", 200), value);
});

test("waiting for a run is bounded and never accepts another run", async () => {
  const phases = ["queued", "running", "passed"], paths = [];
  const api = async (step, method, path) => { paths.push(path); return { run: { id: "a/b", phase: phases.length > 1 ? phases.shift() : phases[0] } }; };
  assert.equal((await until(api, "a/b", run => run.phase === "passed", { interval: 1 })).phase, "passed");
  assert.deepEqual(new Set(paths), new Set(["/api/test-runs/a%2Fb"]));
  assert.equal(paths.length, 3);
  await refused(until(api, "a/b", () => false, { milliseconds: 5, interval: 1 }), "hop seed run did not settle in time");
  await refused(until(api, "other", () => true), "hop seed run state is another run");
});
