import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { seedWorker } from "./package-cutover-worker-seed.mjs";

const refusal = message => error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
};
/** Invented credentials of the two shapes. */
const identity = (letter, id = randomUUID()) => `wts_${id}_${letter.repeat(64)}`, installation = () => `wsi_${randomUUID()}_${"c".repeat(64)}`;
/** Names a repository that no process has made. */
const repository = async (home, name) => join(home, "repos", name);

/**
 * Just enough of the released CLI and its API for the seed. `faults.command` and `faults.http` replace one answer.
 * `faults.token(path, token)` writes the token file in place of the release, and `faults.provisioned(result)` changes the
 * result of the provisioning.
 */
async function fakeRelease(t, faults = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-worker-seed-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = Object.freeze({ home: join(root, "instances", "one", "home") });
  await mkdir(instance.home, { recursive: true, mode: 0o700 });
  const ids = { owner: randomUUID(), worker: randomUUID(), registration: randomUUID(), credential: randomUUID() };
  const tokens = { owner: identity("a"), installation: installation(), worker: identity("b", ids.credential) };
  const calls = [], registrations = [], inputs = [];
  let serving = false;
  const answers = { "identity bootstrap-owner": { principalId: ids.owner, token: tokens.owner }, "auth token": { token: tokens.installation } };

  async function provision(file) {
    const text = await readFile(file, "utf8"), input = JSON.parse(text);
    inputs.push({ file, text, input, mode: (await stat(file)).mode & 0o7777, areaMode: (await stat(dirname(file))).mode & 0o7777 });
    if (input.workerTokenFile) {
      if (faults.token) await faults.token(input.workerTokenFile, tokens.worker);
      else await writeFile(input.workerTokenFile, `${tokens.worker}\n`, { mode: 0o600, flag: "wx" });
    }
    const answer = { projectId: input.project.id, workerId: input.worker.id, workerPrincipalId: input.worker.principalId ?? ids.worker, credentialId: input.workerTokenFile ? ids.credential : null };
    const result = { status: 0, stdout: `${JSON.stringify(answer)}\n`, stderr: "" };
    return { ...result, ...faults.provisioned?.({ ...result, answer, tokens, ids }) };
  }
  const ctx = Object.freeze({ root,
    async run(pkg, target, args, env = {}) {
      assert.deepEqual([pkg, target, serving], ["0.2.0", instance, false]);
      calls.push([args, env]);
      const fault = faults.command?.(args);
      if (fault) return fault;
      if (args[0] === "remote-verification") return provision(args[3]);
      return { status: 0, stdout: JSON.stringify(answers[args.slice(0, 2).join(" ")], null, 2), stderr: "" };
    },
    async serve(pkg, target, extra, action, options) {
      assert.deepEqual([pkg, target, extra, options], ["0.2.0", instance, [], undefined]);
      const server = createServer((request, response) => {
        let body = "";
        request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          registrations.push([request.method, request.url, request.headers.authorization, JSON.parse(body)]);
          const { status, text } = faults.http ?? { status: 201, text: JSON.stringify({ project: { id: ids.registration, launchPreset: "none" } }) };
          response.writeHead(status).end(text);
        });
      });
      await new Promise(accept => server.listen(0, "127.0.0.1", accept));
      serving = true;
      try { return await action({ url: `http://127.0.0.1:${server.address().port}` }); }
      finally { serving = false; await new Promise(accept => { server.close(accept); server.closeAllConnections(); }); }
    } });
  return { ctx, instance, ids, tokens, calls, registrations, inputs };
}

const PROJECT = { id: "cutover-remote", name: "Cutover remote", sourceRemote: "origin" }, WORKER = { id: "cutover-worker", name: "Cutover worker" };

/** What both roles have in common. Returns the one provision input. */
function checkCommon({ ctx, instance, ids, tokens, calls, registrations, inputs }, result) {
  assert.deepEqual(registrations, [["POST", "/api/projects", `Bearer ${tokens.installation}`,
    { name: "synthetic-worker", repositoryPath: join(instance.home, "repos", "worker"), port: 21_874, launchPreset: "none" }]]);
  // Credentials travel in the environment only, and the provisioning is the owner's.
  assert.deepEqual(calls, [[["identity", "bootstrap-owner"], {}], [["auth", "token", "generate"], {}],
    [["remote-verification", "provision", "--file", result.provisionFile], { WORKTREE_CONTROL_OWNER_TOKEN: tokens.owner }]]);
  assert.equal(inputs.length, 1);
  const [{ file, text, input, mode, areaMode }] = inputs;
  assert.deepEqual([file, mode, areaMode, dirname(dirname(file))], [result.provisionFile, 0o600, 0o700, ctx.root]);
  for (const token of Object.values(tokens)) assert.ok(!text.includes(token));
  assert.deepEqual([result.ownerId, result.registrationId], [ids.owner, ids.registration]);
  return input;
}

test("the broker's seed creates the worker and returns the token of its private file", async t => {
  const fake = await fakeRelease(t), { ctx, instance, ids, tokens } = fake;
  const result = await seedWorker(ctx, instance, null, { repository });
  assert.deepEqual(result, { workerId: "cutover-worker", workerName: "Cutover worker", workerPrincipalId: ids.worker, remoteId: "cutover-remote", registrationId: ids.registration,
    ownerId: ids.owner, ownerToken: tokens.owner, installationToken: tokens.installation, workerToken: tokens.worker, credentialId: ids.credential, provisionFile: result.provisionFile });
  const area = dirname(result.provisionFile);
  assert.deepEqual(checkCommon(fake, result), { project: PROJECT, worker: WORKER, localProjectId: ids.registration, presetIds: ["node:test"], callerPrincipalIds: [ids.owner],
    workerTokenFile: join(area, "worker-token") });
  assert.deepEqual((await readdir(area)).sort(), ["provision.json", "worker-token"]);
});

test("the worker's seed imports the broker's principal and gets no credential", async t => {
  const fake = await fakeRelease(t), { ctx, instance, ids, tokens } = fake, principalId = randomUUID();
  const result = await seedWorker(ctx, instance, principalId, { repository });
  assert.deepEqual(result, { workerId: "cutover-worker", workerName: "Cutover worker", workerPrincipalId: principalId, remoteId: "cutover-remote", registrationId: ids.registration,
    ownerId: ids.owner, ownerToken: tokens.owner, installationToken: tokens.installation, workerToken: null, credentialId: null, provisionFile: result.provisionFile });
  assert.deepEqual(checkCommon(fake, result), { project: PROJECT, worker: { ...WORKER, principalId }, localProjectId: ids.registration, presetIds: ["node:test"], callerPrincipalIds: [] });
  assert.deepEqual(await readdir(dirname(result.provisionFile)), ["provision.json"]);
});

test("an unusable imported principal is refused before any command", async t => {
  for (const value of ["", "secret", undefined, 7, randomUUID().toUpperCase(), `${randomUUID()}\n`]) {
    const { ctx, instance, calls } = await fakeRelease(t);
    // An omitted argument is the broker's role, so only a given value can be refused.
    if (value === undefined) { assert.notEqual((await seedWorker(ctx, instance, value, { repository })).workerToken, null); continue; }
    await assert.rejects(seedWorker(ctx, instance, value, { repository }), refusal("worker seed has an unusable imported worker"));
    assert.deepEqual(calls, []);
  }
});

test("a seed that is refused or answered anything else fails with fixed text", async t => {
  const on = (name, result) => ({ command: args => args[0] === name ? { status: 0, stdout: "", stderr: "", ...result } : null });
  const answered = change => ({ provisioned: ({ answer, tokens, ids }) => ({ stdout: `${JSON.stringify({ ...answer, ...change({ tokens, ids }) })}\n` }) });
  const cases = [
    [on("identity", { status: 1, stderr: "secret" }), "hop seed worker owner bootstrap failed"],
    [on("identity", { stdout: "secret" }), "hop seed worker owner bootstrap returned no JSON"],
    [on("identity", { stdout: "null" }), "worker seed has no owner session"],
    [on("identity", { stdout: JSON.stringify({ principalId: randomUUID(), token: installation() }) }), "worker seed has no owner session"],
    [on("identity", { stdout: JSON.stringify({ principalId: "secret", token: identity("a") }) }), "worker seed has no owner"],
    [on("auth", { stdout: JSON.stringify({ token: identity("a") }) }), "worker seed has no installation token"],
    [{ http: { status: 400, text: "secret" } }, "hop seed worker registration was refused"],
    [{ http: { status: 201, text: "secret" } }, "hop seed worker registration returned no JSON"],
    [{ http: { status: 201, text: "null" } }, "worker seed registration has a server"],
    [{ http: { status: 201, text: JSON.stringify({ project: { id: randomUUID(), launchPreset: "node" } }) } }, "worker seed registration has a server"],
    [{ http: { status: 201, text: "{\"project\":{\"id\":\"secret\",\"launchPreset\":\"none\"}}" } }, "worker seed has no registration"],
    [on("remote-verification", { status: 1, stderr: "secret" }), "worker seed provisioning failed"],
    [on("remote-verification", { stdout: "secret" }), "worker seed provisioning returned no JSON"],
    [on("remote-verification", { stdout: "null" }), "worker seed has no worker"],
    [on("remote-verification", { stdout: " ".repeat(1_025) }), "worker seed provisioning answered too much"],
    [answered(() => ({ workerPrincipalId: "secret" })), "worker seed has no worker"],
    [answered(({ ids }) => ({ workerPrincipalId: ids.owner })), "worker seed provisioned another worker"],
    [answered(() => ({ projectId: "secret" })), "worker seed provisioning answered differently"],
    [answered(() => ({ workerId: "secret" })), "worker seed provisioning answered differently"],
    [answered(() => ({ credentialId: randomUUID() })), "worker seed provisioning answered differently"],
    [answered(() => ({ credentialId: null })), "worker seed provisioning answered differently"],
    [answered(({ tokens }) => ({ token: tokens.worker })), "worker seed provisioning answered differently"],
    [{ provisioned: ({ stdout }) => ({ stdout: `${stdout}\n` }) }, "worker seed provisioning answered differently"],
    ...["owner", "installation", "worker"].map(name => [{ provisioned: ({ tokens }) => ({ stderr: `x ${tokens[name]} x` }) }, "worker seed provisioning printed a credential"]),
  ];
  for (const [faults, message] of cases) {
    const { ctx, instance } = await fakeRelease(t, faults);
    await assert.rejects(seedWorker(ctx, instance, null, { repository }), refusal(message));
  }
});

test("the worker's seed refuses another principal and any credential", async t => {
  for (const [change, message] of [
    [{ workerPrincipalId: randomUUID() }, "worker seed provisioned another worker"],
    [{ credentialId: randomUUID() }, "worker seed provisioning answered differently"],
  ]) {
    const { ctx, instance } = await fakeRelease(t, { provisioned: ({ answer }) => ({ stdout: `${JSON.stringify({ ...answer, ...change })}\n` }) });
    await assert.rejects(seedWorker(ctx, instance, randomUUID(), { repository }), refusal(message));
  }
  const fake = await fakeRelease(t);
  await assert.rejects(seedWorker(fake.ctx, fake.instance, fake.ids.owner, { repository }), refusal("worker seed provisioned another worker"));
});

test("a token file that is missing, shared, linked or of another shape is refused", async t => {
  const write = (path, text) => writeFile(path, text, { mode: 0o600, flag: "wx" });
  for (const [token, message] of [
    [async () => {}, "worker seed token file is unreadable"],
    [async (path, value) => { await write(`${path}-real`, `${value}\n`); await symlink(`${path}-real`, path); }, "worker seed token file is unreadable"],
    [async path => { await mkdir(path, { mode: 0o700 }); }, "worker seed token file is not private"],
    [async (path, value) => { await write(path, `${value}\n`); await link(path, `${path}-second`); }, "worker seed token file is not private"],
    [async (path, value) => { await write(path, `${value}\n`); await chmod(path, 0o640); }, "worker seed token file is not private"],
    [async (path, value) => { await write(path, `${value}\n`); await chmod(path, 0o700); }, "worker seed token file is not private"],
    [async path => { await write(path, ""); }, "worker seed token file has another size"],
    [async (path, value) => { await write(path, value); }, "worker seed token file has another size"],
    [async (path, value) => { await write(path, `${value}\n\n`); }, "worker seed token file has another size"],
    [async (path, value) => { await write(path, `${value}x`); }, "worker seed token file has another size"],
    [async path => { await write(path, `${installation()}\n`); }, "worker seed token file holds no worker token"],
    [async (path, value) => { await write(path, `${value.toUpperCase()}\n`); }, "worker seed token file holds no worker token"],
  ]) {
    const { ctx, instance } = await fakeRelease(t, { token });
    await assert.rejects(seedWorker(ctx, instance, null, { repository }), refusal(message));
  }
});

test("a private root that cannot take the provision file fails without its path", async t => {
  const { ctx, instance, calls } = await fakeRelease(t);
  await assert.rejects(seedWorker({ ...ctx, root: join(ctx.root, "absent") }, instance, null, { repository }), refusal("worker seed provision file could not be written"));
  assert.deepEqual(calls.map(([args]) => args[0]), ["identity", "auth"]);
});
