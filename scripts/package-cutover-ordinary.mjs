// Ordinary entry of the candidate on an installation of 0.2.0. Before the upgrade a start and two finite commands are
// refused with one exact answer, and none of them changes a tracked file or leaves an ownership lock. After the upgrade the
// candidate starts twice. Durations are measured and never judged. Every failure is fixed text without output or paths.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeFailure } from "./package-archive-baselines.mjs";
import { check, parse } from "./package-archive-compare.mjs";

const PLAN_DIRECTORY = "data/state.sqlite3.upgrade/";
/** The candidate's refusal of ordinary entry before the upgrade, word for word from its sources. */
const BODY = Object.freeze({
  code: "upgrade_required",
  error: "upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect.",
  nextStep: "upgrade inspect",
  state: "upgrade_needed",
});

const elapsed = begun => Math.round(performance.now() - begun);

/** The action's own fixed failure, or `problem` in place of an error that could hold output or a path. */
async function guarded(problem, action) {
  try { return await action(); } catch (error) { throw safeFailure(error) === error?.message ? error : new Error(`archive: ${problem}`); }
}
/** `ctx.files` leaves the two ownership locks out, so they are looked for here. A link or a directory counts as one. */
async function checkUnlocked(instance, problem) {
  for (const path of [join(instance.data, "state.sqlite3.owner.lock"), join(instance.state, "controller.lock")]) {
    let found = true;
    try { await lstat(path); } catch (error) {
      if (error?.code !== "ENOENT") throw new Error("archive: ownership lock is unreadable");
      found = false;
    }
    check(!found, problem);
  }
}
const filesOf = (ctx, instance) => guarded("installation files are unreadable", () => ctx.files(instance));

/** Exit code 1, nothing on standard output, and exactly the refusal as the last line of standard error. */
function checkRefused(answer, subject) {
  const { status, stdout, stderr } = Object(answer);
  check(status === 1 && stdout === "" && typeof stderr === "string", `${subject} was not refused`);
  check(isDeepStrictEqual(parse(stderr.trimEnd().split("\n").at(-1), `refused ${subject} returned no JSON`), BODY), `${subject} was refused differently`);
}

/**
 * The candidate on a stopped installation of 0.2.0 that nobody has inspected yet. The start comes first, because the runtime
 * allows it only before any other command of the candidate. Returns how long each refusal took, in milliseconds.
 */
export async function checkOrdinaryRefusals(ctx, instance) {
  const before = await filesOf(ctx, instance);
  check(!Object.keys(before).some(path => path.startsWith(PLAN_DIRECTORY)), "installation has an upgrade plan before its ordinary entry");
  await checkUnlocked(instance, "installation holds an ownership lock before its ordinary entry");

  const refuse = async (subject, call) => {
    const begun = performance.now(), answer = await guarded(`${subject} gave no answer`, call), ms = elapsed(begun);
    checkRefused(answer, subject);
    check(isDeepStrictEqual(await filesOf(ctx, instance), before), `refused ${subject} changed the installation`);
    await checkUnlocked(instance, `refused ${subject} left an ownership lock`);
    return ms;
  };
  const refusedStart = await refuse("candidate start", () => ctx.refuseCandidateStart(instance));
  const refusedStatus = await refuse("authentication status", () => ctx.run("candidate", instance, ["auth", "status"]));
  const refusedDescribe = await refuse("session description", () => ctx.run("candidate", instance, ["session", "describe"]));
  return { refusedStart, refusedStatus, refusedDescribe };
}

/**
 * Checks the candidate on the upgraded installation with a start that `onReady(url)` inspects, the configured mode and a second
 * start. Returns the time until each start was ready, without the inspection and the stop, and the time of the command.
 */
export async function checkOrdinaryStarts(ctx, instance, mode, onReady) {
  // Without a mode, an answer that lacks the field would agree with it.
  check(typeof mode === "string" && mode !== "" && typeof onReady === "function", "ordinary start check needs a mode and a readiness check");

  const start = async (subject, inspect) => {
    let ms = null;
    const begun = performance.now();
    await guarded(`${subject} failed`, () => ctx.serve("candidate", instance, [], async ({ url }) => {
      ms = elapsed(begun);
      await inspect(url);
    }));
    check(ms !== null, `${subject} was never ready`);
    await checkUnlocked(instance, `${subject} left an ownership lock`);
    return ms;
  };
  const candidateReady = await start("first candidate start", onReady);

  const begun = performance.now(), answer = await guarded("current authentication status gave no answer", () => ctx.run("candidate", instance, ["auth", "status"])), currentStatus = elapsed(begun);
  const { status, stdout } = Object(answer);
  check(status === 0, "current authentication status was not admitted");
  check(parse(stdout, "current authentication status returned no JSON")?.configuredMode === mode, "current authentication status has another mode");
  await checkUnlocked(instance, "current authentication status left an ownership lock");

  const candidateRestart = await start("second candidate start", async () => {});
  return { candidateReady, currentStatus, candidateRestart };
}
