import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanupRestartFixture, trackFixtureChild } from "./auth-provider-restart-cleanup.mjs";

// Finite private proof. Real owner processes over one retained installation: built
// from shared composition, killed only through their own ChildProcess handle after
// an identity handshake, and reopened by the normal owner path. Software TOTP and
// passkey over a Unix socket with a trusted test peer. No browser, hardware, TLS,
// proxy or service restart is covered, and nothing here is installed anywhere.
//
// Three kinds of case. "recovered": the owner is killed outside a write to a fenced table (after the native
// COMMIT and the fence's confirmed witness, at a held result, between recovery batches, or idle), and the
// next ordinary opening recovers the provider sessions; these keep their original assertions. An ordinary
// fenced write publishes a format 3 witness: `announced` (E0, a fresh E1 and a nonce) at its first fenced
// effect, `prepared` (the final tuple) immediately before its COMMIT, and the confirmed E1 after it
// (security-fence.ts; unit-tested in prepared-recovery.test.ts). "fenced": the owner is killed inside the
// write, before its COMMIT: the announced witness (or a prepared one over a database still at E0) stays, and
// every ordinary opening refuses it. These assert the refusal on an installation of their own: every byte
// unchanged, then `auth fence resume` and the upgrade, and no session from before the crash afterwards.
// "prepared": the owner is killed after the native COMMIT, before the confirmation. The next ordinary opening,
// under both ownership locks and before admission, confirms exactly the prepared E1; nothing is quarantined,
// the session from before the crash still authenticates and the unreleased committed session is recovered.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(tmpdir(), "session-restart-"));
const workerSource = "packages/auth-provider-better-auth-proof/test/fixtures/session-restart-worker.ts";
const authenticatorSource = "packages/auth-provider-better-auth-proof/test/passkey-authenticator.ts";
/** Fixture inputs named in the accepted contract. They approve no deployment policy. */
const BOUNDS = { unreleasedSessions: 2, sessionRows: 4, sessionReconcileBatch: 1 };
const LIMIT_OUTPUT = 65_536, BOOT_MS = 30_000, STEP_MS = 31_000, HOUR_MS = 3_600_000;
const SECRET = randomBytes(32).toString("hex"), PASSWORD = `restart-password-${randomBytes(12).toString("hex")}`, EMAIL = "owner@fixture.invalid";
const ORIGIN = "https://controller.test";
const SESSION_COOKIE = "__Secure-wtc.session_token";
/**
 * The explicit upgrade names its pre-upgrade backup after the database's source schema (upgrade-maintenance.ts:
 * `pre-upgrade-v<source schema>-<UUID>`). Here every upgrade follows fence establishment or `auth fence resume`,
 * which leave the structure at the current step with the marker pending, so the source schema is 62.
 */
const PRE_UPGRADE_BACKUP = /\/pre-upgrade-v62-[0-9a-f-]{36}$/;
const children = new Map();
const output = [], cookiesSeen = new Set();
const counts = { boots: 0, killed: 0, graceful: 0 };
const cases = [];
/**
 * `outcome`: "recovered" (ordinary recovery after the kill), "fenced" (the fence's refusal, resume and
 * quarantine) or "prepared" (startup confirmation of a committed prepared E1, then ordinary recovery).
 */
const record = (id, evidence, outcome = "recovered") => { cases.push({ id, outcome, ...evidence }); };
/** Cases that cannot be expressed any more, by name with the reason. None at present; each one is reported. */
const skipped = [];

function run(args, label) {
  const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  trackFixtureChild(children, child);
  let text = "";
  const collect = bytes => { if (text.length < LIMIT_OUTPUT) text += bytes; };
  child.stdout.on("data", collect); child.stderr.on("data", collect);
  return new Promise((accept, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${label} timed out.`)); }, 120_000);
    child.once("error", reject);
    child.once("close", code => { clearTimeout(timer); children.delete(child); if (code === 0) accept(); else reject(new Error(`${label} failed: ${text.slice(-2000)}`)); });
  });
}
async function emit() {
  const emitted = join(temporary, "worker"), provider = join(temporary, "provider");
  mkdirSync(emitted, { mode: 0o700 }); mkdirSync(provider, { mode: 0o700 });
  for (const [directory, modules] of [[emitted, "node_modules"], [provider, "packages/auth-provider-better-auth-proof/node_modules"]]) {
    writeFileSync(join(directory, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
    symlinkSync(join(root, modules), join(directory, "node_modules"), "dir");
  }
  const tsup = ["node_modules/tsup/dist/cli-default.js", "--format", "esm", "--platform", "node", "--target", "node22"];
  await run([...tsup, workerSource, authenticatorSource, "--out-dir", emitted, "--external", "better-sqlite3"], "worker build");
  await run([...tsup, "packages/auth-provider-better-auth-proof/src/index.ts", "--out-dir", provider,
    "--external", "better-auth", "--external", "@better-auth/core", "--external", "kysely", "--external", "@better-auth/passkey", "--external", "@better-auth/utils"], "provider build");
  const worker = join(emitted, "fixtures/session-restart-worker.js"), authenticator = join(emitted, "passkey-authenticator.js"), entry = join(provider, "index.js");
  const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  return { worker, authenticator, entry, hashes: { workerSha256: sha(worker), providerSha256: sha(entry), authenticatorSha256: sha(authenticator) } };
}

/** One spawned process. Its identity comes from the handshake, never from a lock file. */
class Process {
  constructor(boot, workerPath) {
    this.nonce = randomUUID();
    this.boot = { ...boot, nonce: this.nonce };
    this.child = spawn(process.execPath, [workerPath, JSON.stringify(this.boot)], { cwd: temporary, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    assert(!this.child.spawnargs.some(value => value.includes(PASSWORD) || value.includes(SECRET)), "secrets never reach argv");
    this.exited = trackFixtureChild(children, this.child);
    this.messages = []; this.waiting = [];
    this.pid = this.child.pid;
    for (const stream of [this.child.stdout, this.child.stderr]) stream.on("data", bytes => {
      const text = String(bytes);
      output.push(text.slice(0, 4096));
      if (output.join("").length > LIMIT_OUTPUT) { this.child.kill("SIGKILL"); throw new Error("Fixture output exceeded its bound."); }
    });
    this.child.on("message", message => {
      assert.equal(message.nonce, this.nonce); assert.equal(message.pid, this.child.pid);
      this.confirmed = true;
      this.messages.push(message);
      for (const waiter of [...this.waiting]) if (waiter.match(message)) { this.waiting.splice(this.waiting.indexOf(waiter), 1); waiter.accept(message); }
    });
    this.child.once("error", () => undefined);
  }
  waitFor(...types) {
    const found = this.messages.find(message => types.includes(message.type));
    if (found) { this.messages.splice(this.messages.indexOf(found), 1); return Promise.resolve(found); }
    return new Promise((accept, reject) => {
      const timer = setTimeout(() => reject(new Error(`Fixture process did not report ${types.join("/")}: ${output.join("").slice(-1500)}`)), BOOT_MS);
      const waiter = { match: message => types.includes(message.type), accept: message => { clearTimeout(timer); this.messages.splice(this.messages.indexOf(message), 1); accept(message); } };
      this.waiting.push(waiter);
      this.exited.then(() => { if (this.waiting.includes(waiter) && !this.messages.some(waiter.match)) {
        // Unclaimed reports (a failure's reason, an opening refusal's code), never snapshots.
        const failed = JSON.stringify(this.messages.map(({ type, mode, code, reason, where }) => ({ type, mode, code, reason, where })));
        clearTimeout(timer); reject(new Error(`Fixture process exited before ${types.join("/")} (boot ${counts.boots}, after cases ${cases.map(entry => entry.id).join(",") || "none"}): ${failed} ${output.join("").slice(-1500)}`)); } });
    });
  }
  async command(message, reply) { this.child.send(message); return this.waitFor(reply); }
  async arm(cut) { await this.command({ command: "arm", cut }, "armed"); }
  async snapshot() { return (await this.command({ command: "snapshot" }, "snapshot")).snapshot; }
  /** Only this confirmed child, by handle, and only while it is still that child. */
  async kill() {
    assert(this.confirmed, "a process is signalled only after its identity handshake");
    assert.equal(this.child.exitCode, null);
    assert(this.child.kill("SIGKILL"));
    const result = await this.exited;
    assert.equal(result.signal, "SIGKILL");
    counts.killed++;
  }
  async shutdown() {
    await this.command({ command: "shutdown" }, "closed");
    const result = await this.exited;
    assert.deepEqual(result, { code: 0, signal: null });
    counts.graceful++;
  }
}

class Jar {
  cookies = new Map();
  constructor(socketPath) { this.socketPath = socketPath; }
  retarget(socketPath) { this.socketPath = socketPath; return this; }
  call(path, { method = "POST", body } = {}) {
    return new Promise((accept, reject) => {
      const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
      const headers = { host: "controller.test", "content-type": "application/json", connection: "close", origin: ORIGIN, ...(cookie ? { cookie } : {}) };
      const call = httpRequest({ socketPath: this.socketPath, path: `/api/auth/${path}`, method, headers }, response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          for (const line of response.headers["set-cookie"] ?? []) {
            const pair = line.split(";")[0], index = pair.indexOf("="), name = pair.slice(0, index), value = pair.slice(index + 1);
            if (!value || /max-age=0/i.test(line)) this.cookies.delete(name); else { this.cookies.set(name, value); cookiesSeen.add(value); }
          }
          const text = Buffer.concat(chunks).toString("utf8");
          accept({ status: response.statusCode, body: text ? JSON.parse(text) : {}, cookies: response.headers["set-cookie"] ?? [] });
        });
      });
      call.on("error", reject);
      call.end(body === undefined ? "" : JSON.stringify(body));
    });
  }
  login(password = PASSWORD) { return this.call("sign-in/email", { body: { email: EMAIL, password } }); }
  session() { return this.call("get-session", { method: "GET" }); }
}
async function until(read) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert(Date.now() < deadline, "Bounded wait expired.");
    await pause(25);
  }
}
const dropped = pending => pending.then(result => result, () => ({ dropped: true }));
const noCookie = result => { assert.deepEqual((result.cookies ?? []).filter(line => !/max-age=0/i.test(line)), []); };

function base32(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", bits = [...text.replace(/=+$/, "")].map(character => alphabet.indexOf(character).toString(2).padStart(5, "0")).join("");
  return Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
}
function totp(uri, now) {
  const secret = new URL(uri.replace("otpauth://", "http://")).searchParams.get("secret");
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const digest = createHmac("sha1", base32(secret)).update(counter).digest(), offset = digest[19] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

function installation(name, bounds, secrets = {}) {
  const directory = join(temporary, name);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, "private.json"), JSON.stringify({ secret: SECRET, password: PASSWORD, email: EMAIL, ...secrets }), { mode: 0o600 });
  return { root: directory, bounds, clockOffsetMs: 0, socketPath: join(directory, "s.sock") };
}
const locks = inst => [join(inst.root, "state/controller.lock"), join(inst.root, "data/state.sqlite3.owner.lock")];
const lockPid = path => JSON.parse(readFileSync(path, "utf8")).pid;

function start(emitted, inst, mode = "owner", extra = {}) {
  inst.clockOffsetMs += STEP_MS;
  counts.boots++;
  return new Process({ root: inst.root, mode, clockOffsetMs: inst.clockOffsetMs, provider: emitted.entry, ...inst.bounds, ...extra }, emitted.worker);
}
async function owner(emitted, inst, mode = "owner", extra = {}) {
  const worker = start(emitted, inst, mode, extra);
  worker.opened = (await worker.waitFor("opened")).snapshot;
  worker.recovered = (await worker.waitFor("recovered")).snapshot;
  await worker.waitFor("ready");
  // The normal path replaced any stale record. Nothing here removed a lock.
  for (const path of locks(inst)) assert.equal(lockPid(path), worker.pid);
  return worker;
}
async function offline(emitted, inst, mode, extra = {}) {
  const worker = start(emitted, inst, mode, extra);
  const done = await worker.waitFor("done");
  assert.deepEqual(await worker.exited, { code: 0, signal: null });
  return done;
}
/** A real challenger process against the live owner, while that owner is stopped at its cut. */
async function challenge(emitted, inst) {
  const worker = start(emitted, inst, "challenger");
  const { controller, database } = await worker.waitFor("challenge");
  await worker.exited;
  assert.deepEqual({ controller, database }, { controller: "refused", database: "refused" });
}
function staleLocks(inst, pid) {
  for (const path of locks(inst)) { assert(existsSync(path), "a killed owner leaves its lock"); assert.equal(lockPid(path), pid); }
}
const CUT = {
  beforePublication: { kind: "before-publication", point: "after-native-commit-before-publication" },
  afterPublication: { kind: "after-publication", point: "after-marker-commit-before-write" },
  afterWrite: { kind: "after-write", point: "after-write-before-handler-completion" },
  heldResult: { kind: "held-result", point: "held-result" },
  beforeEvidence: { kind: "sql", point: "native-insert-before-evidence", at: "^INSERT INTO authentication_session_evidence", when: "before" },
  beforeMarker: { kind: "sql", point: "evidence-before-marker", at: "^INSERT INTO authentication_session_issuance", when: "before" },
  beforeCommit: { kind: "sql", point: "before-native-commit", armedBy: '^insert into "authentication_ba_session"', at: "^commit$", when: "before" },
  afterCommit: { kind: "sql", point: "after-native-commit-before-acknowledgment", armedBy: '^insert into "authentication_ba_session"', at: "^commit$", when: "after" },
  insideMark: { kind: "sql", point: "inside-uncommitted-publication", at: "^UPDATE authentication_session_issuance", when: "after" },
  lostAcknowledgment: { kind: "sql", point: "commit-acknowledgment-lost", armedBy: '^insert into "authentication_ba_session"', at: "^commit$", when: "after", effect: "throw" },
  recoveryBatch: { kind: "sql", point: "inside-recovery-batch", at: '^DELETE FROM "authentication_ba_session"', when: "after" },
  betweenBatches: { kind: "sql", point: "between-recovery-batches", at: '^DELETE FROM "authentication_ba_session"', when: "before", nth: 2 },
  beforeRecovery: { kind: "sql", point: "before-first-recovery-batch", at: '^DELETE FROM "authentication_ba_session"', when: "before" },
};

/** Stops a live owner at a cut, proves the locks, kills it and leaves stale locks for the next boot. */
async function crashAt(emitted, inst, worker, cut, act, { contested = false } = {}) {
  await worker.arm(cut);
  const pending = dropped(act());
  const message = await worker.waitFor("cut");
  assert.equal(message.point, cut.point);
  if (contested) await challenge(emitted, inst);
  await worker.kill();
  staleLocks(inst, worker.pid);
  return { held: message.snapshot, response: await pending };
}
const added = (after, before) => after.filter(id => !before.includes(id));
const without = (snapshot, ...keys) => { const copy = structuredClone(snapshot); for (const key of keys) delete copy[key]; return copy; };

/** R1, R2, R7: the session is exactly what disappears, and nothing else moves. */
async function pendingCycles(emitted, inst, first, label, times, { prepare, act, expect }) {
  let worker = first;
  const ids = [];
  for (let index = 0; index < times; index++) {
    const context = await prepare?.(worker, index);
    const before = await worker.snapshot();
    const { held, response } = await crashAt(emitted, inst, worker, CUT.beforePublication, () => act(worker, context), { contested: index === 0 });
    assert.equal(response.dropped, true, "no response leaves before publication");
    const [id, ...rest] = added(held.pending, before.pending);
    assert.equal(rest.length, 0); assert(id, `${label} left a pending session`);
    assert(held.sessions.includes(id) && held.evidence.some(row => row.id === id));
    worker = await owner(emitted, inst);
    // The fresh owner found the committed triple, then removed exactly that row.
    assert(worker.opened.pending.includes(id));
    assert(!worker.recovered.sessions.includes(id) && !worker.recovered.evidence.some(row => row.id === id) && !worker.recovered.issuance.some(row => row.id === id));
    assert.deepEqual(worker.recovered.sessions, worker.opened.sessions.filter(value => value !== id));
    await expect?.(worker, { before, held, id, context });
    ids.push(id);
  }
  record(`${label}-pending`, { cycles: times, distinctSessions: new Set(ids).size, sessionsAfter: worker.recovered.sessions.length, issuanceAfter: worker.recovered.issuance.length });
  return worker;
}

async function writers(emitted) {
  const { PasskeyAuthenticator } = await import(pathToFileURL(emitted.authenticator).href);
  const inst = installation("writers", BOUNDS);
  let worker = await owner(emitted, inst, "seed"), password = PASSWORD;
  const jar = () => new Jar(inst.socketPath);
  const kept = jar();
  assert.equal((await kept.login()).status, 200);
  const unrelated = (await worker.snapshot()).sessions;
  assert.equal(unrelated.length, 1);
  const samePlainState = (now, before) => assert.deepEqual(without(now, "pending"), without(before, "pending"));

  // R1 + R2: plain password, more than B times with fresh PIDs.
  worker = await pendingCycles(emitted, inst, worker, "plain-password", BOUNDS.sessionRows + 2, {
    act: () => jar().login(),
    expect: (next, { before }) => { samePlainState(next.recovered, before); },
  });

  // R5 and R6 (killed inside a native mint, inside the publication's transaction, after the native COMMIT
  // before its acknowledgment, a lost acknowledgment, a poisoned owner) are all kills inside a write to a
  // fenced table: see fencedCrashes, each on an installation of its own.

  // R2 + R7: password replacement. The new password and the revocation stay. Only the new session goes.
  worker = await pendingCycles(emitted, inst, worker, "password-replacement", BOUNDS.sessionRows + 2, {
    prepare: async (_, index) => {
      const client = jar();
      assert.equal((await client.login(password)).status, 200);
      return { client, next: `restart-replacement-${index}-${randomBytes(8).toString("hex")}`, was: password };
    },
    act: (_, { client, was, next }) => client.call("change-password", { body: { currentPassword: was, newPassword: next } }),
    expect: async (next, { before, context }) => {
      assert.notDeepEqual(next.recovered.password, before.password, "the committed password stays");
      assert.deepEqual(next.recovered.sessions, [], "revoked sessions stay revoked and the unreleased one is gone");
      assert.deepEqual((await context.client.session()).body, { authenticated: false });
      assert.equal((await jar().login(context.was)).status, 401);
      password = context.next;
      assert.equal((await jar().login(password)).status, 200);
    },
  });
  // Each replacement cycle's follow-up login leaves one session. The next replacement revokes it, so reset by revocation here.
  const reset = jar();
  assert.equal((await reset.login(password)).status, 200);
  const fresh = `restart-reset-${randomBytes(8).toString("hex")}`;
  assert.equal((await reset.call("change-password", { body: { currentPassword: password, newPassword: fresh } })).status, 200);
  password = fresh;

  // R4: the parent really holds this cookie when the owner dies, before its handler finished.
  const received = jar();
  const before = await worker.snapshot();
  await worker.arm(CUT.afterWrite);
  const pendingResponse = dropped(received.login(password));
  const message = await worker.waitFor("cut");
  assert.equal(message.point, CUT.afterWrite.point);
  const held = message.snapshot;
  let receiptTimer;
  try {
    const response = await Promise.race([
      pendingResponse,
      new Promise((_, reject) => { receiptTimer = setTimeout(() => reject(new Error("Client did not receive the response before the crash.")), BOOT_MS); }),
    ]);
    assert.equal(response.status, 200);
    assert(received.cookies.has(SESSION_COOKIE), "the parent received the cookie first");
    assert.equal(worker.child.exitCode, null);
    assert.equal(worker.child.signalCode, null);
    await challenge(emitted, inst);
    await worker.kill();
    staleLocks(inst, worker.pid);
  } finally { clearTimeout(receiptTimer); }
  const [receivedId] = added(held.sessions, before.sessions);
  const receivedDeadline = held.issuance.find(row => row.id === receivedId).deadline;
  assert.equal(held.issuance.find(row => row.id === receivedId).state, "may_publish");
  worker = await owner(emitted, inst);
  assert(worker.recovered.sessions.includes(receivedId), "a possibly received session survives");
  const current = await received.retarget(inst.socketPath).session();
  assert.equal(current.body.authenticated, true); assert.equal(current.body.expiresAt, receivedDeadline);
  assert.equal(worker.recovered.issuance.find(row => row.id === receivedId).deadline, receivedDeadline);
  record("cookie-received-before-kill", { authenticatedAfterRestart: true, deadlineUnchanged: true, unrelatedKept: worker.recovered.sessions.includes(before.sessions[0]) });

  // R3: marked, nothing written, killed. Every boot keeps counting them, until the next issuer is refused.
  const retained = [receivedId];
  while ((await worker.snapshot()).sessions.length < BOUNDS.sessionRows) {
    const prior = await worker.snapshot();
    const crash = await crashAt(emitted, inst, worker, CUT.afterPublication, () => jar().login(password));
    assert.equal(crash.response.dropped, true, "nothing was written");
    const [id] = added(crash.held.sessions, prior.sessions);
    assert.equal(crash.held.issuance.find(row => row.id === id).state, "may_publish");
    worker = await owner(emitted, inst);
    assert(worker.recovered.sessions.includes(id), "may_publish survives an ordinary restart");
    retained.push(id);
  }
  const full = await worker.snapshot();
  const refused = await jar().login(password);
  assert.equal(refused.status, 503); assert.equal(refused.body.code, "database_busy"); noCookie(refused);
  const replacement = await received.call("change-password", { body: { currentPassword: password, newPassword: `restart-refused-${randomBytes(8).toString("hex")}` } });
  assert.equal(replacement.status, 503); noCookie(replacement);
  assert.deepEqual(without(await worker.snapshot(), "pending"), without(full, "pending"), "no native mint and no password write");
  for (let index = 0; index < 2; index++) {
    await worker.kill();
    worker = await owner(emitted, inst);
    assert.deepEqual(worker.recovered.sessions, full.sessions);
    const again = await jar().login(password);
    assert.equal(again.status, 503); noCookie(again);
  }
  record("may-publish-saturates-across-boots", { rows: full.sessions.length, bound: BOUNDS.sessionRows, refusedAcrossBoots: 3, replacementRefused: true });

  // R10: one private clock, moved only between boots, against deadlines stored on earlier boots.
  const deadlines = full.issuance.map(row => Date.parse(row.deadline)).sort((a, b) => a - b);
  await worker.kill();
  inst.clockOffsetMs = deadlines[0] - Date.now() - 2 * 60_000 - STEP_MS;
  worker = await owner(emitted, inst);
  assert.deepEqual(worker.recovered.sessions, full.sessions, "nothing expires before its original deadline");
  await worker.kill();
  inst.clockOffsetMs = deadlines.at(-1) - Date.now() + HOUR_MS / 60;
  worker = await owner(emitted, inst);
  assert.deepEqual(worker.recovered.sessions, [], "all expired rows pruned at boot, one per batch");
  assert.deepEqual(worker.recovered.issuance, []);
  assert.equal(worker.opened.sessions.length, BOUNDS.sessionRows);
  assert.equal((await jar().login(password)).status, 200);
  record("expiry-private-clock", { survivedBeforeDeadline: true, prunedAtDeadline: BOUNDS.sessionRows, batch: BOUNDS.sessionReconcileBatch, roomFreed: true });

  // R9: two held flights at U, killed. Q=1 recovery killed between batches, then resumed. A kill inside a
  // batch is a kill inside a fenced DELETE: see fencedCrashes.
  {
    const standing = await worker.snapshot();
    await worker.arm(CUT.heldResult);
    const logins = [jar(), jar()].map(client => dropped(client.login(password)));
    const heldStates = [(await worker.waitFor("held")).snapshot, (await worker.waitFor("held")).snapshot];
    assert.equal(heldStates[1].pending.length, 2);
    const third = await jar().login(password);
    assert.equal(third.status, 503, "U refuses a third issuer while B still has room");
    assert.equal((await worker.snapshot()).pending.length, 2);
    await worker.kill();
    await Promise.all(logins);
    const between = start(emitted, inst, "owner", { cut: CUT.betweenBatches });
    assert.equal((await between.waitFor("opened")).snapshot.pending.length, 2, "both held sessions are pending at the opening");
    await between.waitFor("cut");
    assert(!existsSync(inst.socketPath), "no issuer can reach an owner still recovering");
    await between.kill();
    worker = start(emitted, inst);
    assert.equal((await worker.waitFor("opened")).snapshot.pending.length, 1, "the committed batch stayed");
    worker.recovered = (await worker.waitFor("recovered")).snapshot;
    await worker.waitFor("ready");
    assert.deepEqual(worker.recovered.pending, []);
    assert.deepEqual(worker.recovered.sessions, standing.sessions);
    record("recovery-batches", { heldPending: 2, afterKillBetween: 1, resumed: 0, batch: BOUNDS.sessionReconcileBatch, thirdIssuerRefused: true });
  }

  // Selection replaces every prior session, so start the factor writers from real enrollment.
  const enrollee = jar();
  if (!(await enrollee.session()).body.authenticated) assert.equal((await enrollee.login(password)).status, 200);
  const started = await enrollee.call("two-factor/enable", { body: { password } });
  assert.equal(started.status, 200);
  const uri = started.body.totpURI;
  const now = () => Date.now() + inst.clockOffsetMs;
  assert.equal((await enrollee.call("two-factor/verify-totp", { body: { code: totp(uri, now()) } })).body.outcome, "enrolled");
  await worker.kill();
  worker = await owner(emitted, inst);
  const stable = snapshot => without(snapshot, "pending", "step", "receipts", "charges");

  // R2 + R7: TOTP. The step and the charge stay committed. The code cannot be replayed.
  worker = await pendingCycles(emitted, inst, worker, "totp-login", BOUNDS.sessionRows + 2, {
    prepare: async () => {
      const client = jar();
      assert.equal((await client.login(password)).body.outcome, "challenge");
      return { client, code: totp(uri, now()) };
    },
    act: (_, { client, code }) => client.call("two-factor/verify-totp", { body: { code } }),
    expect: async (next, { before, held, context }) => {
      assert.deepEqual(stable(next.recovered), stable(before));
      assert.equal(next.recovered.step, held.step); assert(held.step > (before.step ?? 0), "the step advanced");
      assert.deepEqual(next.recovered.receipts, held.receipts);
      const replay = await context.client.retarget(inst.socketPath).call("two-factor/verify-totp", { body: { code: context.code } });
      assert(replay.status >= 400); noCookie(replay);
    },
  });

  // R2 + R7: passkey, alongside TOTP as an alternative.
  const enrolling = jar(), authenticator = new PasskeyAuthenticator();
  assert.equal((await enrolling.login(password)).body.outcome, "challenge");
  assert.equal((await enrolling.call("two-factor/verify-totp", { body: { code: totp(uri, now()) } })).status, 200);
  const options = async (client, kind) => (await client.call(`passkey/generate-${kind}-options`, { method: "GET" })).body.options;
  const registered = await enrolling.call("passkey/verify-registration", { body: { response: authenticator.register(await options(enrolling, "register"), { attestationNone: true }) } });
  assert.equal(registered.body.outcome, "staged");
  const confirmed = await enrolling.call("passkey/verify-confirmation", { body: { response: authenticator.assert(await options(enrolling, "confirm"), { counter: 0 }) } });
  assert.equal(confirmed.body.outcome, "enrolled");
  await worker.kill();
  worker = await owner(emitted, inst);
  worker = await pendingCycles(emitted, inst, worker, "passkey-login", BOUNDS.sessionRows + 2, {
    prepare: async () => {
      const client = jar();
      return { client, response: authenticator.assert(await options(client, "authenticate")) };
    },
    act: (_, { client, response }) => client.call("passkey/verify-authentication", { body: { response } }),
    expect: (next, { before, held }) => {
      assert.deepEqual(without(next.recovered, "pending", "counter", "receipts", "charges"), without(before, "pending", "counter", "receipts", "charges"));
      assert.equal(next.recovered.counter, held.counter); assert(held.counter > (before.counter ?? 0), "the counter advanced");
      assert.deepEqual(next.recovered.receipts, held.receipts);
    },
  });

  // Orderly shutdown of an owner holding valid may_publish sessions is a clean handoff.
  const last = jar();
  assert.equal((await last.login(password)).body.outcome, "challenge");
  assert.equal((await last.call("two-factor/verify-totp", { body: { code: totp(uri, now()) } })).status, 200);
  const marked = await worker.snapshot();
  assert(marked.issuance.some(row => row.state === "may_publish"));
  await worker.shutdown();
  for (const path of locks(inst)) assert(!existsSync(path), "orderly shutdown releases both owners");
  worker = await owner(emitted, inst);
  assert.deepEqual(worker.recovered.issuance, marked.issuance);
  assert.equal((await last.session()).body.authenticated, true);
  await worker.shutdown();
  record("orderly-shutdown-retention", { retained: marked.issuance.length, exitCode: 0, sessionStillCurrent: true });
}

/** The database file and a non-empty WAL by their bytes: what a refused opening must leave as it was. */
function databaseFiles(inst) {
  const path = join(inst.root, "data/state.sqlite3"), sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  const wal = `${path}-wal`;
  return { database: sha(path), wal: existsSync(wal) && readFileSync(wal).length ? sha(wal) : "empty" };
}
/** An owner boot that the ordinary admission refuses before any store, recovery or listener exists. */
async function refusedOpening(emitted, inst, code) {
  const before = databaseFiles(inst), worker = start(emitted, inst);
  const refusal = await worker.waitFor("refused-opening");
  assert.equal(refusal.code, code); assert.equal(refusal.listening, false);
  assert.deepEqual(await worker.exited, { code: 0, signal: null });
  assert.deepEqual(databaseFiles(inst), before, "a refused opening writes nothing");
}
/** The fence's external witness record, read from its private file: its bytes, and its payload. */
const witnessPath = inst => join(inst.root, "data/state.sqlite3.security/witness.json");
const witnessBytes = inst => readFileSync(witnessPath(inst));
const witness = inst => JSON.parse(readFileSync(witnessPath(inst), "utf8")).payload;
/**
 * An ordinary format 3 witness in `state` with a fresh E1, over a confirmed base of the same installation,
 * file and binding as `seeded`. The base is the checkpoint confirmed last before the killed transaction:
 * an earlier transaction of the same request (the mint before its publication) may have confirmed a later
 * epoch than `seeded` had.
 */
function ordinaryWitness(inst, state, seeded) {
  const payload = witness(inst), identity = record => ({ format: record.format, binding: record.binding, installation: record.installation, file: record.file, state: record.state });
  assert.deepEqual({ format: payload.format, purpose: payload.purpose, state: payload.state }, { format: 3, purpose: "ordinary", state });
  assert.deepEqual(identity(payload.base), identity(seeded), "the witness names a confirmed checkpoint of the same installation and file");
  assert.match(payload.nextEpoch, /^[0-9a-f]{64}$/); assert.notEqual(payload.nextEpoch, payload.base.epoch, "E1 is fresh");
  return payload;
}

/**
 * One kill inside a write to a fenced table, before its COMMIT, on a fresh installation of its own: a
 * seeded owner with one published session, then `crash`, which kills the owner with the fence's ordinary
 * witness `announced` (or `prepared` when the kill came after the preparation, before SQLite's COMMIT ran:
 * the database is still at E0). Asserted for every such kill, as designed: that witness stays; the next
 * ordinary opening is refused with security_fence_recovery_required, before any store, recovery or
 * listener, with every byte of the database and the witness unchanged (no automatic recovery of E0); the
 * operator's resume and upgrade succeed; their quarantine leaves no session, evidence or issuance row, the
 * session from before the crash no longer authenticates and the password from before no longer signs in.
 * What SQLite kept of the killed transaction is not observable on this path: no ordinary opening reads it.
 */
async function fencedCrash(emitted, label, crash, { state = "announced" } = {}) {
  const inst = installation(`fenced-${label}`, BOUNDS);
  const jar = () => new Jar(inst.socketPath);
  let worker = await owner(emitted, inst, "seed");
  const kept = jar();
  assert.equal((await kept.login()).status, 200);
  await until(async () => witness(inst).state === "confirmed");
  const base = witness(inst), before = await worker.snapshot();
  assert.equal(before.sessions.length, 1);
  const evidence = await crash({ inst, worker, before, jar });
  ordinaryWitness(inst, state, base);
  const left = witnessBytes(inst);
  await refusedOpening(emitted, inst, "security_fence_recovery_required");
  assert.deepEqual(witnessBytes(inst), left, "the refused opening published nothing");
  await refusedOpening(emitted, inst, "security_fence_recovery_required");
  assert.deepEqual(witnessBytes(inst), left, "a second opening refuses the same witness again");
  const backups = join(inst.root, "maintenance-backups");
  mkdirSync(backups, { mode: 0o700 });
  const resumed = await offline(emitted, inst, "maintain", { maintenance: "resume", backup: backups });
  assert.equal(resumed.before.code, "security_fence_recovery_required"); assert.equal(resumed.fence.trusted, true);
  assert.equal(resumed.upgrade.state, "current"); assert.match(resumed.upgrade.backup, PRE_UPGRADE_BACKUP);
  assert.equal(witness(inst).state, "confirmed");
  worker = await owner(emitted, inst);
  for (const rows of [worker.opened, worker.recovered]) {
    assert.deepEqual(rows.sessions, [], "no session from before the crash survives the resume");
    assert.deepEqual(rows.evidence, []); assert.deepEqual(rows.issuance, []);
  }
  assert.equal((await kept.retarget(inst.socketPath).session()).body.authenticated, false, "the session from before the crash does not authenticate");
  const again = await jar().login();
  assert.notEqual(again.status, 200, "the password from before the crash was quarantined"); noCookie(again);
  await worker.shutdown();
  record(label, { ...evidence, witness: state, refusal: "security_fence_recovery_required", refusedBoots: 2, rowsChanged: 0, resumedAndUpgraded: true, sessionsAfterResume: 0 }, "fenced");
}

/**
 * One kill after the native COMMIT of a fenced write, before the fence confirmed it, on a fresh
 * installation of its own. The witness is the ordinary `prepared` record over the confirmed base. The
 * next ordinary opening (the controller's, holding the controller lock and the database owner lock)
 * confirms exactly that E1 with its prepared policy and owner before admission, then runs the ordinary
 * session recovery: the committed but unreleased session is removed, the session from before the crash
 * still authenticates and its password still signs in. Nothing is quarantined and no operator acts.
 */
async function preparedCrash(emitted, label, crash) {
  const inst = installation(`prepared-${label}`, BOUNDS);
  const jar = () => new Jar(inst.socketPath);
  let worker = await owner(emitted, inst, "seed");
  const kept = jar();
  assert.equal((await kept.login()).status, 200);
  await until(async () => witness(inst).state === "confirmed");
  const base = witness(inst), before = await worker.snapshot();
  assert.equal(before.sessions.length, 1);
  const evidence = await crash({ inst, worker, before, jar });
  const prepared = ordinaryWitness(inst, "prepared", base);
  assert.match(prepared.digest, /^[0-9a-f]{64}$/);
  // The opening confirms E1 before admission; the session recovery that follows is the next fenced write
  // and confirms an epoch of its own. Stop the opening owner just before that write to read the witness.
  const opening = start(emitted, inst, "owner", { cut: CUT.beforeRecovery });
  const [id, ...rest] = added((await opening.waitFor("opened")).snapshot.pending, before.pending);
  assert.equal(rest.length, 0); assert(id, "the committed write's unreleased session reached the admitted opening");
  await opening.waitFor("cut");
  assert(!existsSync(inst.socketPath), "no issuer can reach an owner still recovering");
  assert.deepEqual(witness(inst), { ...prepared.base, epoch: prepared.nextEpoch, state: "confirmed", policy: prepared.policy, owner: prepared.owner },
    "the opening confirmed exactly the prepared E1 with its final tuple, before any later write");
  // Killed before its first recovery write: nothing was announced, so the next opening is ordinary.
  await opening.kill();
  staleLocks(inst, opening.pid);
  worker = await owner(emitted, inst);
  assert.deepEqual(worker.opened.pending, [...before.pending, id].sort(), "the unreleased session is still there for the ordinary recovery");
  assert(!worker.recovered.sessions.includes(id) && !worker.recovered.evidence.some(row => row.id === id) && !worker.recovered.issuance.some(row => row.id === id));
  assert.deepEqual(worker.recovered.sessions, before.sessions, "the session from before the crash is kept");
  assert.equal((await kept.retarget(inst.socketPath).session()).body.authenticated, true, "the session from before the crash still authenticates");
  assert.equal((await jar().login()).status, 200, "the password from before the crash still signs in");
  await worker.shutdown();
  assert.equal(witness(inst).state, "confirmed");
  record(label, { ...evidence, witness: "prepared", recoveredAtOpening: "confirmed-E1", operatorRecovery: false, unreleasedRemoved: 1, sessionKept: true }, "prepared");
}

/** R5, R6 and the kill inside a recovery batch: every kill inside a write to a fenced table. */
async function fencedCrashes(emitted) {
  // R5: killed inside the native mint's transaction, after its first fenced INSERT: announced, E0.
  for (const cut of [CUT.beforeEvidence, CUT.beforeMarker]) {
    await fencedCrash(emitted, `mint-${cut.point}`, async ({ inst, worker, jar }) => {
      const { response } = await crashAt(emitted, inst, worker, cut, () => jar().login());
      assert.equal(response.dropped, true);
      return { cut: cut.point };
    });
  }
  // R5: killed at the native COMMIT statement, after the preparation, before SQLite ran it: a prepared
  // witness over E0 (old-epoch ambiguity), which is never recovered automatically.
  await fencedCrash(emitted, `mint-${CUT.beforeCommit.point}`, async ({ inst, worker, before, jar }) => {
    const { held, response } = await crashAt(emitted, inst, worker, CUT.beforeCommit, () => jar().login());
    assert.equal(response.dropped, true);
    assert.deepEqual(added(held.pending, before.pending).length, 1, "the cut is inside the mint, before its COMMIT");
    return { cut: CUT.beforeCommit.point };
  }, { state: "prepared" });
  // R5: killed after the publication's UPDATE, inside its transaction.
  await fencedCrash(emitted, "publication-before-commit", async ({ inst, worker, before, jar }) => {
    const { held, response } = await crashAt(emitted, inst, worker, CUT.insideMark, () => jar().login());
    assert.equal(response.dropped, true);
    const [id] = added(held.sessions, before.sessions);
    assert.equal(held.issuance.find(row => row.id === id).state, "may_publish", "the cut really is after the UPDATE, inside its transaction");
    return { cut: CUT.insideMark.point, uncommitted: "may_publish" };
  });
  // R5: killed after the native COMMIT returned, before the fence confirmed it. The database already holds
  // the state after the write, and the prepared witness binds it: the next ordinary opening confirms E1.
  await preparedCrash(emitted, "native-commit-before-acknowledgment", async ({ inst, worker, before, jar }) => {
    const { held } = await crashAt(emitted, inst, worker, CUT.afterCommit, () => jar().login());
    const [id] = added(held.pending, before.pending);
    assert(id, "the native COMMIT was visible before the kill");
    return { cut: CUT.afterCommit.point, committedBeforeKill: true };
  });
  // R6: the COMMIT acknowledgment lost while the process lives. The live fence cannot prove the outcome of
  // a committed authority write, so it fails closed in that owner, which then refuses all admitted work and
  // keeps the prepared witness. After the kill, the next ordinary opening confirms the committed E1.
  await preparedCrash(emitted, "lost-acknowledgment-live", async ({ inst, worker, jar }) => {
    await worker.arm(CUT.lostAcknowledgment);
    const refused = await jar().login();
    assert.equal(refused.status, 503); noCookie(refused);
    worker.child.send({ command: "snapshot" });
    const after = await worker.waitFor("snapshot", "command-failed");
    assert.equal(after.type, "command-failed", "the owner refuses admitted work after the lost acknowledgment");
    assert.equal(witness(inst).state, "prepared", "the latched owner keeps the prepared witness");
    await worker.kill();
    staleLocks(inst, worker.pid);
    return { status: refused.status, code: refused.body.code, liveOwnerRefusesWork: true };
  });
  // R6: a failed COMMIT whose ROLLBACK also fails poisons the owner inside the fenced transaction.
  await fencedCrash(emitted, "poisoned-owner", async ({ inst, worker: seeded, jar }) => {
    await seeded.shutdown();
    const worker = await owner(emitted, inst, "owner", { fault: "poison" });
    const refused = await jar().login();
    assert.equal(refused.status, 503); noCookie(refused);
    await worker.kill();
    staleLocks(inst, worker.pid);
    return { status: refused.status, code: refused.body.code };
  });
  // R9: two held flights, killed; then the Q=1 recovery killed inside its first fenced DELETE batch.
  await fencedCrash(emitted, "recovery-inside-batch", async ({ inst, worker, jar }) => {
    await worker.arm(CUT.heldResult);
    const logins = [jar(), jar()].map(client => dropped(client.login()));
    await worker.waitFor("held");
    assert.equal((await worker.waitFor("held")).snapshot.pending.length, 2);
    await worker.kill();
    await Promise.all(logins);
    assert.equal(witness(inst).state, "confirmed", "the held flights had committed and been confirmed");
    const inside = start(emitted, inst, "owner", { cut: CUT.recoveryBatch });
    assert.equal((await inside.waitFor("opened")).snapshot.pending.length, 2);
    await inside.waitFor("cut");
    assert(!existsSync(inst.socketPath), "no issuer can reach an owner still recovering");
    await inside.kill();
    staleLocks(inst, inside.pid);
    return { heldPending: 2, cut: CUT.recoveryBatch.point };
  });
}

/**
 * R12 + R13 with a genuine schema-40 row. Since the explicit offline upgrade, an ordinary start migrates
 * nothing: the operator establishes the fence with a backup and upgrades; after a restore, the start is
 * refused at its opening until the operator resumes and upgrades again, and the resume's quarantine leaves
 * no restored or later session to recover.
 */
async function restored(emitted) {
  const schema40 = join(root, "src/server/infrastructure/sqlite/fixtures/schema-v40.sql");
  const bounds = { ...BOUNDS, sessionRows: 6 };
  const inst = installation("restored", bounds, { schema40 });
  await offline(emitted, inst, "seed-v40");
  await refusedOpening(emitted, inst, "security_fence_establishment_required");
  const maintenanceBackups = join(inst.root, "maintenance-backups");
  mkdirSync(maintenanceBackups, { mode: 0o700 });
  const established = await offline(emitted, inst, "maintain", { maintenance: "establish", backup: maintenanceBackups });
  assert.equal(established.before.code, "security_fence_establishment_required"); assert.equal(established.before.schemaVersion, 40);
  assert.equal(established.fence.trusted, true); assert.match(established.fence.backup, /\/pre-establishment-v40-[0-9a-f-]{36}$/);
  assert.deepEqual(established.upgrade.state, "current"); assert.match(established.upgrade.backup, PRE_UPGRADE_BACKUP);
  let worker = await owner(emitted, inst, "seed");
  assert(worker.opened.sessions.includes("legacy-unmarked"), "the upgrade preserved the expired unmarked row");
  assert.deepEqual(worker.opened.issuance, [], "nothing was backfilled");
  assert(worker.recovered.sessions.includes("legacy-unmarked"), "recovery and expiry never touch an unmarked row");
  const released = new Jar(inst.socketPath), later = new Jar(inst.socketPath);
  assert.equal((await released.login()).status, 200);
  await worker.arm(CUT.heldResult);
  const pendingLogin = later.login();
  const { snapshot: atBackup } = await worker.waitFor("held");
  assert.equal(atBackup.pending.length, 1);
  const snapshotDirectory = join(inst.root, "snapshot");
  await worker.command({ command: "backup", backup: snapshotDirectory }, "backed-up");
  await worker.arm(undefined);
  await worker.command({ command: "release-held" }, "released");
  assert.equal((await pendingLogin).status, 200, "this session was published after the snapshot");
  assert(later.cookies.has(SESSION_COOKIE));
  await worker.shutdown();
  const { snapshot: restoredRows } = await offline(emitted, inst, "restore", { backup: snapshotDirectory });
  assert.deepEqual(restoredRows.issuance, atBackup.issuance);
  assert.deepEqual(restoredRows.sessions, atBackup.sessions);
  assert(restoredRows.sessions.includes("legacy-unmarked"), "the restore brought back the unmarked row");

  // The restored database is refused at the start's opening, twice, with every byte (and so the pending
  // snapshot row) as the restore left it.
  for (let attempt = 0; attempt < 2; attempt++) await refusedOpening(emitted, inst, "security_fence_recovery_required");
  // After a restore: resume, inspect and apply. The quarantine removes every restored session and issuance row.
  const resumed = await offline(emitted, inst, "maintain", { maintenance: "resume", backup: maintenanceBackups });
  assert.equal(resumed.before.code, "security_fence_recovery_required"); assert.equal(resumed.fence.trusted, true);
  assert.deepEqual(resumed.upgrade.state, "current");
  worker = await owner(emitted, inst);
  for (const rows of [worker.opened, worker.recovered]) {
    assert.deepEqual(rows.issuance, [], "no restored issuance row survives the resume"); assert.deepEqual(rows.pending, []);
    assert.deepEqual(rows.sessions, [], "no restored session survives the resume");
  }
  for (const jar of [released, later]) assert.equal((await jar.session()).body.authenticated, false, "neither the restored nor the later session authenticates");
  await worker.shutdown();
  record("restored-snapshot-refused", { pending: atBackup.pending.length, publishedAfterSnapshot: true, unmarkedKept: true, refusedBoots: 2, rowsChanged: 0,
    refusal: "security_fence_recovery_required", resumedAndUpgraded: true, sessionsAfterResume: 0 }, "fenced");
}

let primaryFailure;
try {
  const emitted = await emit();
  await writers(emitted);
  await fencedCrashes(emitted);
  await restored(emitted);
  const by = outcome => cases.filter(entry => entry.outcome === outcome).map(entry => entry.id);
  const summary = { casesRun: cases.length, recovered: by("recovered"), fencedOutcome: by("fenced"), preparedRecovered: by("prepared"), skipped };
  // One line per record: a run log keeps whole lines, and evidence must not end mid-case.
  const report = [...cases.map(entry => JSON.stringify(entry)), JSON.stringify({ summary }), JSON.stringify({ result: "passed", source: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).length > 0, ...emitted.hashes, bounds: BOUNDS, ...counts,
    cases: cases.length, fencedCases: summary.fencedOutcome.length, preparedCases: summary.preparedRecovered.length, skippedCases: skipped.length })];
  const everything = `${output.join("")}${report.join("")}`;
  for (const secret of [PASSWORD, SECRET, ...cookiesSeen]) assert(!everything.includes(secret), "no credential reaches a report or a process stream");
  console.log(report.join("\n"));
} catch (error) {
  primaryFailure = error;
  throw error;
} finally {
  try {
    await cleanupRestartFixture(children, () => rmSync(temporary, { recursive: true, force: true }));
  } catch (cleanupFailure) {
    if (primaryFailure) throw new AggregateError([primaryFailure, cleanupFailure], "Fixture failed and cleanup was not successful.");
    throw cleanupFailure;
  }
}
