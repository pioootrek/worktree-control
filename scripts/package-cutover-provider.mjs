// A 0.2.0 installation with accounts, taken to the candidate on its one original instance: seeded and signed in with the
// released provider, upgraded, given the candidate's provider before the candidate's first start, and then served.
// The provider's private configuration file is in no backup and no plan, so this case compares it byte by byte. Its text
// holds the signing secret: it stays in memory here, and every failure is fixed text.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
// Static named imports make a missing step fail when the entry loads this case, before any download or install.
import { seedProvider, snapshotProvider, verifyProviderPlan, verifyProviderUpgrade } from "./package-cutover-provider-seed.mjs";
import { checkProviderSessions, releasedSessions } from "./package-cutover-provider-sessions.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
/** Released and candidate serve the same origin: passkeys, cookies and the configuration are bound to it. */
const ORIGIN = "https://controller.test";
const CONFIGURATION = "authentication-provider.json";
/** The packages' own bound of that file. */
const CONFIGURATION_BYTES = 8 * 1024;
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/, REVISION = /^[0-9a-f]{32}$/;
/** The candidate's whole answer to a new signing secret where one exists. */
const REGENERATION_REFUSED = Object.freeze({ code: "configuration_secret_preservation_required", error: "Existing signing material must be preserved." });

const text = value => typeof value === "string" && value.length > 0;
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
/** A JSON object of a command, or the fixed failure. */
function record(output, problem) {
  const value = parse(output, problem);
  check(value !== null && typeof value === "object" && !Array.isArray(value), problem);
  return value;
}

/** Two different built modules below the private root, in the spelling that the configuration stores. */
function checkEntries(ctx, entries) {
  const paths = [entries?.releasedEntry, entries?.candidateEntry];
  for (const path of paths) {
    const inside = text(path) && isAbsolute(path) && resolve(path) === path ? relative(ctx.root, path) : "";
    check(inside.endsWith("/dist/index.js") && !inside.startsWith("../"), "provider entry is not a module below the private root");
  }
  check(paths[0] !== paths[1], "provider entries are one module");
}

/** The private configuration: its exact text and its value. Every check is of the opened file. */
async function readConfiguration(instance) {
  let content = null, handle;
  try {
    handle = await open(join(instance.data, CONFIGURATION), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600 && stat.size > 0 && stat.size <= CONFIGURATION_BYTES) {
      // One byte more than the size, which stays within the bound, so that a file that grows meanwhile is refused and not read on.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      for (let count = 1; count > 0 && length < buffer.length; length += count) ({ bytesRead: count } = await handle.read(buffer, length, buffer.length - length));
      if (length === stat.size) content = buffer.toString("utf8", 0, length);
    }
  } catch { /* Refused below, without the path. */ }
  finally { await handle?.close().catch(() => {}); }
  check(content !== null, "provider configuration is not a private file of a valid size");
  return { content, value: record(content, "provider configuration is unreadable") };
}
/** The configuration names exactly this module and origin, and holds a secret of at least 32 bytes. */
function checkConfiguration({ value }, entry) {
  const { secret, ...rest } = value;
  check(text(secret) && /^[A-Za-z0-9_-]+$/.test(secret) && Buffer.from(secret, "base64url").length >= 32, "provider configuration holds no signing secret");
  same(rest, { format: 1, providerId: "better-auth", entry: pathToFileURL(entry).href, baseURL: `${ORIGIN}/api/auth` }, "provider configuration names another module or origin");
}
const checkUnchanged = async (instance, before, problem) => check((await readConfiguration(instance)).content === before.content, problem);

/** One candidate command with protected input in a private file, which is gone again when this settles. */
async function runWithInput(ctx, instance, args, input) {
  let directory;
  try {
    try {
      directory = await mkdtemp(join(ctx.root, "input-"));
      await writeFile(join(directory, "input.json"), JSON.stringify(input), { mode: 0o600, flag: "wx" });
    } catch { throw new Error("archive: protected input could not be written"); }
    return await ctx.run("candidate", instance, [...args, "--input-file", join(directory, "input.json")]);
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => { throw new Error("archive: protected input could not be removed"); });
  }
}
/** The answer of one candidate command that must succeed. `name` is a literal of this file. */
function answered({ status, stdout }, name) {
  check(status === 0, `candidate ${name} failed`);
  return record(stdout, `candidate ${name} returned no JSON`);
}

/**
 * Puts the candidate's module into the configuration of the stopped installation. A new signing secret is refused first,
 * with every byte of the file kept. Then only the module changes. Returns the new configuration.
 */
async function replaceModule(ctx, instance, before, candidateEntry) {
  const configure = kind => runWithInput(ctx, instance, ["auth", "provider", "configure"], { module: candidateEntry, origin: ORIGIN, signingSecret: { kind } });

  const refused = await configure("generate");
  check(refused.status === 1 && refused.stdout === "", "candidate did not refuse a new signing secret");
  same(parse(refused.stderr.trimEnd().split("\n").at(-1), "refused signing secret returned no JSON"), REGENERATION_REFUSED, "candidate refused a new signing secret differently");
  await checkUnchanged(instance, before, "refused signing secret changed the provider configuration");

  same(answered(await configure("preserve"), "provider configuration"), { configured: true, configurationRestartRequired: false }, "candidate configured the provider differently");
  const after = await readConfiguration(instance);
  same(after.value, { ...before.value, entry: pathToFileURL(candidateEntry).href }, "provider replacement changed more than the module");
  return after;
}

/** What the candidate says about its provider. Stopped it has loaded none, and served it runs the configured one. */
async function checkStatus(ctx, instance, served) {
  const status = answered(await ctx.run("candidate", instance, ["auth", "provider", "status"]), "provider status");
  same(status, {
    configuration: "valid", activeMode: served ? "better-auth" : null, configuredMode: "better-auth", modeRestartRequired: false,
    maintenance: served ? "ready" : "not_loaded", configurationRestartRequired: false,
    recovery: { password: "protected-local", factors: "preserve-by-default", reset: served ? "supported" : "not_loaded" },
    productionAccountModeAvailable: served,
  }, `${served ? "served" : "stopped"} candidate has another provider status`);
}

/**
 * A new person, created and enrolled by the operator while the installation is stopped. Only the candidate's own module
 * can enroll for the candidate, so this also proves which one is configured.
 */
async function enrollHuman(ctx, instance, seed) {
  const created = answered(await ctx.run("candidate", instance, ["account", "create", "human"]), "account creation").account, id = created?.accountId;
  check(text(id) && ACCOUNT_ID.test(id) && ![seed.owner.id, seed.human.id, seed.agent.id].includes(id), "candidate created no new account");
  const summary = { accountId: id, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false };
  same(created, summary, "candidate created another account");

  const email = "enrolled-after-upgrade@example.test", password = randomBytes(24).toString("base64url");
  const receipt = answered(await runWithInput(ctx, instance, ["account", "enroll", id], { email, name: "Enrolled", password }), "account enrollment");
  check(isDeepStrictEqual(Object.keys(receipt).sort(), ["accountId", "revision"]) && receipt.accountId === id && REVISION.test(receipt.revision), "candidate enrolled another account");
  same(answered(await ctx.run("candidate", instance, ["account", "get", id]), "account lookup"),
    { account: { ...summary, enrollment: "active", roles: { installation: [], projects: [] }, adminRevision: "0" } }, "enrolled account has another state");
  return { id, email, password };
}

/** The counters of the session checks, and nothing else of their result. */
function sessionCoverage(result) {
  const { ownerCookie, humanCookie, freshLogins, rejectedTokens } = result ?? {};
  // Whether a session of the release survives is a finding. Any other answer is a failure.
  check([ownerCookie, humanCookie].every(status => status === 200 || status === 401), "released session has another outcome");
  check(freshLogins === 3 && rejectedTokens === 3, "session checks are incomplete");
  return { ownerCookie, humanCookie, freshLogins, rejectedTokens };
}

/** The whole case with the given steps, which only a test replaces. The order is the operator's: nothing of the candidate starts with the old module. */
export async function proveProvider(ctx, entries, steps) {
  checkEntries(ctx, entries);
  const { releasedEntry, candidateEntry } = entries, instance = await ctx.instance("provider");
  const seed = await steps.seedProvider(ctx, instance, releasedEntry);
  check([seed?.owner?.id, seed?.human?.id, seed?.agent?.id].every(text), "provider seed is incomplete");
  const cookies = await steps.releasedSessions(ctx, instance, seed);
  const snapshot = await steps.snapshotProvider(ctx, instance, seed), before = await readConfiguration(instance);
  checkConfiguration(before, releasedEntry);

  let planned = false;
  // The upgrade waits for this callback before it applies, so the callback waits for the verification.
  const { applyMs } = await steps.upgrade(ctx, instance, SCHEMA, null, async (plan, payload) => { await steps.verifyProviderPlan(plan, payload, seed); planned = true; });
  check(planned, "upgrade plan was not verified");
  await steps.verifyProviderUpgrade(ctx, instance, seed, snapshot);
  await checkUnchanged(instance, before, "upgrade changed the provider configuration");

  const replaced = await replaceModule(ctx, instance, before, candidateEntry);
  await checkStatus(ctx, instance, false);
  const enrolled = await enrollHuman(ctx, instance, seed);

  const sessions = await ctx.serve("candidate", instance, ["--public-url", ORIGIN], async ({ url }) => {
    await checkStatus(ctx, instance, true);
    return steps.checkProviderSessions(url, seed, cookies, enrolled, snapshot.authenticatedAt);
  });
  await checkUnchanged(instance, replaced, "candidate start changed the provider configuration");
  return { sourceSchema: SCHEMA, applyMs, configurationKept: true, regenerationRefused: true, secretPreserved: true, enrolledAccounts: 1, ...sessionCoverage(sessions) };
}

/** `entries` are the installed modules `{ releasedEntry, candidateEntry }`. Returns counters, booleans, a time and HTTP status numbers only. */
export async function checkProvider(ctx, baseline, entries) {
  check(baseline === BASELINE, "unsupported provider baseline");
  return proveProvider(ctx, entries, { seedProvider, releasedSessions, snapshotProvider, upgrade, verifyProviderPlan, verifyProviderUpgrade, checkProviderSessions });
}
