import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { safeFailure } from "./package-archive-baselines.mjs";
import { client, RUNS, until } from "./package-cutover-seed.mjs";

const refused = (action, message) => assert.rejects(action, error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
});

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
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
      seen.push([request.method, request.url, request.headers.authorization, request.headers["content-type"], body]);
      if (request.url === "/moved") { response.writeHead(302, { location: "/ok" }).end(); return; }
      response.writeHead(request.url === "/refused" ? 403 : 200).end(request.url === "/broken" ? "secret" : "{\"ok\":true}");
    });
  });
  await new Promise(accept => server.listen(0, "127.0.0.1", accept));
  t.after(() => new Promise(accept => { server.close(accept); server.closeAllConnections(); }));
  const api = client(`http://127.0.0.1:${server.address().port}`, "synthetic");
  assert.deepEqual(await api("probe", "GET", "/ok", 200), { ok: true });
  assert.deepEqual(await api("probe", "POST", "/ok", 200, { a: 1 }), { ok: true });
  assert.deepEqual(seen, [["GET", "/ok", "Bearer synthetic", undefined, ""], ["POST", "/ok", "Bearer synthetic", "application/json", "{\"a\":1}"]]);
  await refused(api("probe", "GET", "/refused", 200), "hop seed probe was refused");
  await refused(api("probe", "GET", "/broken", 200), "hop seed probe returned no JSON");
  await refused(api("probe", "GET", "/moved", 200), "hop seed probe got no answer");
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
