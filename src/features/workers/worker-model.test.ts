import { describe, expect, it } from "vitest";

import { WORKER_MAX_PRESETS } from "@/shared/contracts/remote-operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { remoteVerificationConfigSchema } from "@/cli/remote-verification";
import { assertWorkerListenerExposure } from "@/cli/worker-listener-exposure";
import {
  BLANKS, COMMANDS, DEPENDENCY_BLANKS, changesExecutor, changesNothing, draftInput, draftOf, draftProblems, listenerConfiguration, newWorker, nextReadIn, presetOffers, randomSuffix, rereadIn, setupAfter, setupOnceListed, showsRegistered, standingOf,
  suggestedId, withBlanks, withdrawable, withdrawalInput, workerConfiguration, workerMapping, workerPresets, workersVerdict, type WorkerDraft,
} from "./worker-model";

const AT = "2026-12-26T10:00:00.000Z", PROJECT = "p-web";
const worker = (change: Partial<ProjectWorker> = {}): ProjectWorker =>
  ({ workerId: "office", name: "Office", presetIds: ["node:test", "node:lint"], lastContactAt: AT, connected: true, ready: true, accountId: "agent-ci", ...change });
const draft = (change: Partial<WorkerDraft> = {}): WorkerDraft => ({ name: "Office", workerId: "office", ownId: true, suffix: "", presetIds: ["node:test"], accountId: "agent-ci", ...change });
const none = new Set<string>();
const ACCOUNT = { mode: "better-auth", archived: false } as const;

describe("the state of a worker", () => {
  it("tells work from silence and from a first contact that is due", () => {
    expect(standingOf(worker(), ACCOUNT)).toBe("working");
    expect(standingOf(worker({ connected: false }), ACCOUNT)).toBe("silent");
    expect(standingOf(worker({ connected: false, lastContactAt: null }), ACCOUNT)).toBe("waiting");
  });

  it("names what a worker lacks, as far as the session is told", () => {
    const stopped = (accountId: string | null | undefined) => worker({ ready: false, accountId });
    expect(standingOf(stopped("agent-ci"), ACCOUNT)).toBe("role");
    // Registered before the accounts, or after them.
    expect(standingOf(stopped(null), ACCOUNT)).toBe("register");
    for (const mode of ["open", "token"] as const) expect(standingOf(stopped("agent-ci"), { mode, archived: false })).toBe("register");
    expect(standingOf(stopped(undefined), ACCOUNT)).toBe("blocked");
    // In an archived project nobody can work, whatever else there is.
    for (const accountId of ["agent-ci", null, undefined]) for (const mode of ["better-auth", "token", "open"] as const) expect(standingOf(stopped(accountId), { mode, archived: true })).toBe("archived");
  });

  it("says whether a test can be sent away", () => {
    const silent = worker({ workerId: "rack", connected: false });
    expect(workersVerdict([worker()], ACCOUNT)).toEqual({ tone: "good", text: "one", working: 1 });
    expect(workersVerdict([worker(), worker({ workerId: "rack" })], ACCOUNT)).toEqual({ tone: "good", text: "all", working: 2 });
    expect(workersVerdict([worker(), silent], ACCOUNT)).toEqual({ tone: "attention", text: "some", working: 1 });
    expect(workersVerdict([silent], ACCOUNT)).toEqual({ tone: "attention", text: "none", working: 0 });
  });

  it("is read often only while a page waits for its first contact, and while that can still come soon", () => {
    const fresh = [worker(), worker({ workerId: "rack", lastContactAt: null })];
    const steady = nextReadIn(fresh, null, 0);
    expect(nextReadIn(fresh, "rack", 0)).toBeLessThan(steady);
    expect(nextReadIn(fresh, "rack", 10_000)).toBe(steady);
    expect(nextReadIn(fresh, "office", 0)).toBe(steady);
    // This one cannot report before somebody changes something.
    expect(nextReadIn([worker({ ready: false, lastContactAt: null })], "office", 0)).toBe(steady);
    expect(nextReadIn([], "office", 0)).toBe(steady);
  });

  it("is read again after a failure, ever more slowly, unless the access itself was refused", () => {
    expect([0, 1, 2, 3, 4, 9].map(failures => rereadIn("busy", failures))).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(rereadIn("unavailable", 0)).toBe(5_000);
    expect(rereadIn("failed", 0)).toBe(60_000);
    expect([rereadIn("access", 0), rereadIn(null, 0)]).toEqual([null, null]);
  });
});

describe("the form", () => {
  it("suggests an ID of the name that the contract takes, with an end of its own", () => {
    expect(suggestedId("Komputer w biurze", "k7x2")).toBe("komputer-w-biurze-k7x2");
    expect(suggestedId("  Łódź: szafa #2 ", "k7x2")).toBe("lodz-szafa-2-k7x2");
    expect(suggestedId("Café Größe", "k7x2")).toBe("cafe-grosse-k7x2");
    expect(suggestedId("***", "k7x2")).toBe("worker-k7x2");
    expect(suggestedId("工作", "k7x2")).toBe("worker-k7x2");
    expect(suggestedId("  ", "k7x2")).toBe("");
    expect(suggestedId("a".repeat(47) + " end", "k7x2")).toBe(`${"a".repeat(47)}-k7x2`);
    expect(draftProblems(draft({ workerId: suggestedId("x".repeat(500), "k7x2") }), "better-auth", none)).toEqual([]);
  });

  it("gives every form another end, which its suggestions keep", () => {
    const ends = Array.from({ length: 200 }, randomSuffix);
    expect(ends.every(end => /^[a-z0-9]{4}$/.test(end))).toBe(true);
    expect(new Set(ends).size).toBeGreaterThan(190);
    expect(newWorker().suffix).toMatch(/^[a-z0-9]{4}$/);
  });

  it("names what is missing in the order of the fields", () => {
    expect(draftProblems(newWorker(), "better-auth", none)).toEqual(["name", "id", "presets", "account"]);
    expect(draftProblems(newWorker(), "token", none)).toEqual(["name", "id", "presets"]);
    expect(draftProblems(draft(), "better-auth", none)).toEqual([]);
    expect(draftProblems(draft({ name: "x".repeat(121) }), "better-auth", none)).toEqual(["nameLong"]);
    expect(draftProblems(draft({ name: "a\u0007b" }), "better-auth", none)).toEqual(["nameControl"]);
    expect(draftProblems(draft({ workerId: "an id" }), "better-auth", none)).toEqual(["id"]);
    expect(draftProblems(draft(), "better-auth", new Set(["office"]))).toEqual(["idTaken"]);
    expect(draftProblems(draft({ presetIds: Array.from({ length: WORKER_MAX_PRESETS + 1 }, (_, index) => `p${index}`) }), "better-auth", none)).toEqual(["presetsMany"]);
  });

  it("sends an account only in the mode that has them, and a confirmation only when it was given", () => {
    const common = { projectId: PROJECT, workerId: "office", name: "Office", presetIds: ["node:test"] };
    expect(draftInput(draft({ name: "  Office " }), PROJECT, "better-auth")).toEqual({ ...common, accountId: "agent-ci" });
    for (const mode of ["open", "token"] as const) expect(draftInput(draft(), PROJECT, mode)).toEqual(common);
    expect(draftInput(draft(), PROJECT, "better-auth", true)).toEqual({ ...common, accountId: "agent-ci", replaceExecutor: true });
  });

  it("offers every preset the page knows once, by name, and none the contract refuses", () => {
    expect(presetOffers(["node:test", "a b", "node:build"], [worker()], ["mine", "node:test"])).toEqual(["mine", "node:build", "node:lint", "node:test"]);
  });
});

describe("a change of a worker", () => {
  it("counts as none while everything is as it was, whether the worker can work or not", () => {
    const same = draftInput(draftOf(worker(), "better-auth"), PROJECT, "better-auth");
    expect(changesNothing(worker(), same)).toBe(true);
    expect(changesNothing(worker(), { ...same, presetIds: ["node:lint", "node:test"] })).toBe(true);
    expect(changesNothing(worker(), { ...same, name: "Rack" })).toBe(false);
    expect(changesNothing(worker(), { ...same, accountId: "agent-b" })).toBe(false);
    // An account without its role is not helped by another registration.
    expect(changesNothing(worker({ ready: false }), same)).toBe(true);
    // Registering it again is what brings back one from another way of signing in.
    expect(changesNothing(worker({ ready: false }), draftInput(draftOf(worker(), "token"), PROJECT, "token"))).toBe(false);
  });

  it("knows another executor, and none where the session is not told", () => {
    expect(changesExecutor(worker(), { accountId: "agent-b" })).toBe(true);
    expect(changesExecutor(worker(), {})).toBe(true);
    expect(changesExecutor(worker({ accountId: null }), {})).toBe(false);
    expect(changesExecutor(worker({ accountId: undefined }), { accountId: "agent-b" })).toBe(false);
  });

  it("says what the other machine has left to do", () => {
    const same = draftInput(draftOf(worker(), "better-auth"), PROJECT, "better-auth");
    expect(setupAfter(null, same)).toBe("new");
    expect(setupAfter(worker(), { ...same, name: "Rack" })).toBeNull();
    expect(setupAfter(worker(), { ...same, presetIds: ["node:test"] })).toBe("presets");
    expect(setupAfter(worker(), { ...same, accountId: "agent-b", presetIds: ["node:test"] })).toBe("renewed");
    expect(setupAfter(worker(), { ...same, accountId: "agent-b" })).toBe("executor");
    expect(setupAfter(worker({ lastContactAt: null }), { ...same, accountId: "agent-b" })).toBe("first");
    expect(setupAfter(worker({ ready: false }), { ...same, presetIds: ["node:test"] })).toBe("presets");
    expect(setupAfter(worker({ lastContactAt: null }), { ...same, presetIds: ["node:test"] })).toBe("first");
    expect(setupAfter(null, { ...same, replaceExecutor: true })).toBe("taken");
  });

  it("tells a new machine from one that already works for another project, once", () => {
    expect(setupOnceListed(worker({ lastContactAt: null }), "new")).toBe("first");
    expect(setupOnceListed(worker(), "new")).toBe("joined");
    for (const reason of ["first", "joined", "taken", "presets", "executor", "renewed", null] as const) expect(setupOnceListed(worker(), reason)).toBe(reason);
  });

  it("withdraws under the present account, and in a mode without accounts takes over what an account left", () => {
    expect(withdrawalInput(worker(), PROJECT, "better-auth")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [], accountId: "agent-ci" });
    expect(withdrawalInput(worker(), PROJECT, "token")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [], replaceExecutor: true });
    expect(withdrawalInput(worker({ accountId: null }), PROJECT, "token")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [] });
    expect([withdrawable(worker(), "better-auth"), withdrawable(worker({ accountId: null }), "better-auth"), withdrawable(worker({ accountId: null }), "open")]).toEqual([true, false, true]);
  });

  it("finds in the list what a lost answer would have said", () => {
    const input = draftInput(draftOf(worker(), "better-auth"), PROJECT, "better-auth");
    expect(showsRegistered([worker()], input)).toBe(true);
    for (const change of [{ workerId: "rack" }, { name: "Rack" }, { presetIds: ["node:test"] }, { accountId: "agent-b" }, { accountId: undefined }]) expect(showsRegistered([worker(change)], input), JSON.stringify(change)).toBe(false);
    // The installation's worker stands there after a change of the mode too, but it cannot work.
    const own = draftInput(draftOf(worker({ accountId: null }), "token"), PROJECT, "token");
    expect([showsRegistered([worker({ accountId: null })], own), showsRegistered([worker({ accountId: null, ready: false })], own)]).toEqual([true, false]);
  });
});

describe("the configuration of the other machine", () => {
  const VALUES: Record<string, string> = { CONTROLLER_ADDRESS: "build.example.test:8443", LOCAL_PROJECT_ID: "local-1", NODE_VERSION: "24.15.0", "/PNPM_DIRECTORY": "/opt/tools", PNPM_VERSION: "11.5.2" };
  const filled = (text: string) => [...BLANKS, ...DEPENDENCY_BLANKS].reduce((json, blank) => json.replaceAll(blank, VALUES[blank] ?? blank.toLowerCase()), text);

  it("is one finished file that the worker starts with, with or without dependencies, once the blanks are filled in", () => {
    for (const mode of ["better-auth", "token", "open"] as const) for (const dependencies of [true, false]) {
      const text = workerConfiguration(worker(), PROJECT, mode, dependencies);
      for (const blank of BLANKS) expect(text.includes(blank), `${blank} in ${mode}`).toBe(mode !== "open" || blank !== "/TOKEN_FILE");
      for (const blank of DEPENDENCY_BLANKS) expect(text.includes(blank)).toBe(dependencies);
      const parsed = remoteVerificationConfigSchema.safeParse(JSON.parse(filled(text)));
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      const setup = parsed.data!.worker!.mappings[0]!.dependencySetup;
      // The policy to start with runs no script of a package. The file is pnpm's own, and not a command or a stub.
      expect(setup === undefined ? null : [setup.scripts, setup.pnpmEntryPoint]).toEqual(dependencies ? ["ignore", "/opt/tools/node_modules/pnpm/bin/pnpm.mjs"] : null);
    }
  });

  it("is one entry for a machine that has a file, the same as in the whole", () => {
    for (const dependencies of [true, false]) {
      const whole = JSON.parse(workerConfiguration(worker(), PROJECT, "token", dependencies)) as { worker: { mappings: unknown[] } };
      expect(whole.worker.mappings).toEqual([JSON.parse(workerMapping(worker(), PROJECT, dependencies))]);
    }
    expect(JSON.parse(`{${workerPresets(worker())}}`)).toEqual({ presetIds: ["node:test", "node:lint"] });
  });

  it("has a file for the controller too, which an open installation can only start with its eyes open", () => {
    for (const mode of ["better-auth", "token", "open"] as const) {
      const { listener } = remoteVerificationConfigSchema.parse(JSON.parse(listenerConfiguration(mode)));
      expect(assertWorkerListenerExposure(listener!, mode)).toBe(mode === "open" ? "acknowledged" : "closed");
    }
  });

  it("starts the worker without its dashboard on the network, and quotes a project's name for the shell", () => {
    for (const command of [COMMANDS.start, COMMANDS.startTrusting, COMMANDS.listen]) expect(command).toContain(" --host 127.0.0.1 ");
    expect(COMMANDS.register("Bob's $HOME")).toContain(`--name 'Bob'\\''s $HOME' --repository`);
  });

  it("is shown in pieces that make the same text, each blank on its own", () => {
    const text = workerConfiguration(worker(), PROJECT, "token", false);
    const pieces = withBlanks(text);
    expect(pieces.map(piece => piece.text).join("")).toBe(text);
    expect(pieces.flatMap(piece => (piece.blank ? [piece.text] : []))).toEqual([...BLANKS]);
    expect(withBlanks("start --config /CONFIGURATION_FILE")).toEqual([{ text: "start --config ", blank: false }, { text: "/CONFIGURATION_FILE", blank: true }]);
  });
});
