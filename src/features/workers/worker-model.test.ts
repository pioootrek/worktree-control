import { describe, expect, it } from "vitest";

import { WORKER_MAX_PRESETS } from "@/shared/contracts/remote-operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { remoteVerificationConfigSchema } from "@/cli/remote-verification";
import {
  BLANKS, changesExecutor, changesNothing, draftInput, draftOf, draftProblems, NEW_WORKER, nextReadIn, presetOffers, setupAfter, setupOnceListed, showsRegistered, standingOf,
  suggestedId, withBlanks, withdrawable, withdrawalInput, workerConfiguration, workerMapping, workersVerdict, type WorkerDraft,
} from "./worker-model";

const AT = "2026-12-26T10:00:00.000Z", PROJECT = "p-web";
const worker = (change: Partial<ProjectWorker> = {}): ProjectWorker =>
  ({ workerId: "office", name: "Office", presetIds: ["node:test", "node:lint"], lastContactAt: AT, connected: true, ready: true, accountId: "agent-ci", ...change });
const draft = (change: Partial<WorkerDraft> = {}): WorkerDraft => ({ name: "Office", workerId: "office", ownId: true, presetIds: ["node:test"], accountId: "agent-ci", ...change });
const none = new Set<string>();

describe("the state of a worker", () => {
  it("tells work from silence and from a first contact that is due", () => {
    expect(standingOf(worker(), "account")).toBe("working");
    expect(standingOf(worker({ connected: false }), "account")).toBe("silent");
    expect(standingOf(worker({ connected: false, lastContactAt: null }), "account")).toBe("waiting");
  });

  it("names what a worker lacks, as far as the session is told", () => {
    const stopped = (accountId: string | null | undefined) => worker({ ready: false, accountId });
    expect(standingOf(stopped("agent-ci"), "account")).toBe("role");
    // Registered before the accounts, or after them.
    expect(standingOf(stopped(null), "account")).toBe("register");
    for (const mode of ["open", "token"] as const) expect(standingOf(stopped("agent-ci"), mode)).toBe("register");
    expect(standingOf(stopped(undefined), "account")).toBe("blocked");
  });

  it("says whether a test can be sent away", () => {
    const silent = worker({ workerId: "rack", connected: false });
    expect(workersVerdict([worker()], "account")).toEqual({ tone: "good", text: "one", working: 1 });
    expect(workersVerdict([worker(), worker({ workerId: "rack" })], "account")).toEqual({ tone: "good", text: "all", working: 2 });
    expect(workersVerdict([worker(), silent], "account")).toEqual({ tone: "attention", text: "some", working: 1 });
    expect(workersVerdict([silent], "account")).toEqual({ tone: "attention", text: "none", working: 0 });
  });

  it("is read often only while a first contact can still come soon", () => {
    const steady = nextReadIn([worker()], 0);
    const eager = nextReadIn([worker(), worker({ workerId: "rack", lastContactAt: null })], 0);
    expect(eager).toBeLessThan(steady);
    expect(nextReadIn([worker({ lastContactAt: null })], 10_000)).toBe(steady);
    // This one cannot report before somebody changes something.
    expect(nextReadIn([worker({ ready: false, lastContactAt: null })], 0)).toBe(steady);
    expect(nextReadIn([], 0)).toBe(steady);
  });
});

describe("the form", () => {
  it("suggests an ID of the name that the contract takes and the project does not have", () => {
    expect(suggestedId("Komputer w biurze", none)).toBe("komputer-w-biurze");
    expect(suggestedId("  Łódź: szafa #2 ", none)).toBe("lodz-szafa-2");
    expect(suggestedId("Café Größe", none)).toBe("cafe-grosse");
    expect(suggestedId("Office", new Set(["office", "office-2"]))).toBe("office-3");
    expect(suggestedId("***", none)).toBe("");
    expect(suggestedId("工作", none)).toBe("");
    const long = suggestedId("a".repeat(47) + " end", none);
    expect(long).toBe("a".repeat(47));
    expect(draftProblems(draft({ workerId: suggestedId("x".repeat(500), none) }), "account", none)).toEqual([]);
  });

  it("names what is missing in the order of the fields", () => {
    expect(draftProblems(NEW_WORKER, "account", none)).toEqual(["name", "id", "presets", "account"]);
    expect(draftProblems(NEW_WORKER, "token", none)).toEqual(["name", "id", "presets"]);
    expect(draftProblems(draft(), "account", none)).toEqual([]);
    expect(draftProblems(draft({ name: "x".repeat(121) }), "account", none)).toEqual(["nameLong"]);
    expect(draftProblems(draft({ name: "a\u0007b" }), "account", none)).toEqual(["nameControl"]);
    expect(draftProblems(draft({ workerId: "an id" }), "account", none)).toEqual(["id"]);
    expect(draftProblems(draft(), "account", new Set(["office"]))).toEqual(["idTaken"]);
    expect(draftProblems(draft({ presetIds: Array.from({ length: WORKER_MAX_PRESETS + 1 }, (_, index) => `p${index}`) }), "account", none)).toEqual(["presetsMany"]);
  });

  it("sends an account only in the mode that has them, and a confirmation only when it was given", () => {
    const common = { projectId: PROJECT, workerId: "office", name: "Office", presetIds: ["node:test"] };
    expect(draftInput(draft({ name: "  Office " }), PROJECT, "account")).toEqual({ ...common, accountId: "agent-ci" });
    for (const mode of ["open", "token"] as const) expect(draftInput(draft(), PROJECT, mode)).toEqual(common);
    expect(draftInput(draft(), PROJECT, "account", true)).toEqual({ ...common, accountId: "agent-ci", replaceExecutor: true });
  });

  it("offers every preset the page knows once, by name, and none the contract refuses", () => {
    expect(presetOffers(["node:test", "a b", "node:build"], [worker()], ["mine", "node:test"])).toEqual(["mine", "node:build", "node:lint", "node:test"]);
  });
});

describe("a change of a worker", () => {
  it("counts as none only while the worker can work and everything is as it was", () => {
    const same = draftInput(draftOf(worker(), "account"), PROJECT, "account");
    expect(changesNothing(worker(), same)).toBe(true);
    expect(changesNothing(worker(), { ...same, presetIds: ["node:lint", "node:test"] })).toBe(true);
    expect(changesNothing(worker(), { ...same, name: "Rack" })).toBe(false);
    expect(changesNothing(worker(), { ...same, accountId: "agent-b" })).toBe(false);
    // Registering it again is what brings it back.
    expect(changesNothing(worker({ ready: false }), same)).toBe(false);
  });

  it("knows another executor, and none where the session is not told", () => {
    expect(changesExecutor(worker(), { accountId: "agent-b" })).toBe(true);
    expect(changesExecutor(worker(), {})).toBe(true);
    expect(changesExecutor(worker({ accountId: null }), {})).toBe(false);
    expect(changesExecutor(worker({ accountId: undefined }), { accountId: "agent-b" })).toBe(false);
  });

  it("says what the other machine has left to do", () => {
    const same = draftInput(draftOf(worker(), "account"), PROJECT, "account");
    expect(setupAfter(null, same)).toBe("new");
    expect(setupAfter(worker(), { ...same, name: "Rack" })).toBeNull();
    expect(setupAfter(worker(), { ...same, presetIds: ["node:test"] })).toBe("presets");
    expect(setupAfter(worker(), { ...same, accountId: "agent-b", presetIds: ["node:test"] })).toBe("executor");
    expect(setupAfter(worker({ ready: false }), same)).toBe("executor");
  });

  it("tells a new machine from one that already works for another project, once", () => {
    expect(setupOnceListed(worker({ lastContactAt: null }), "new")).toBe("first");
    expect(setupOnceListed(worker(), "new")).toBe("joined");
    for (const reason of ["first", "joined", "presets", "executor", null] as const) expect(setupOnceListed(worker(), reason)).toBe(reason);
  });

  it("withdraws under the present account, and in a mode without accounts takes over what an account left", () => {
    expect(withdrawalInput(worker(), PROJECT, "account")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [], accountId: "agent-ci" });
    expect(withdrawalInput(worker(), PROJECT, "token")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [], replaceExecutor: true });
    expect(withdrawalInput(worker({ accountId: null }), PROJECT, "token")).toEqual({ projectId: PROJECT, workerId: "office", name: "Office", presetIds: [] });
    expect([withdrawable(worker(), "account"), withdrawable(worker({ accountId: null }), "account"), withdrawable(worker({ accountId: null }), "open")]).toEqual([true, false, true]);
  });

  it("finds in the list what a lost answer would have said", () => {
    const input = draftInput(draftOf(worker(), "account"), PROJECT, "account");
    expect(showsRegistered([worker()], input)).toBe(true);
    for (const change of [{ workerId: "rack" }, { name: "Rack" }, { presetIds: ["node:test"] }, { accountId: "agent-b" }, { accountId: undefined }]) expect(showsRegistered([worker(change)], input), JSON.stringify(change)).toBe(false);
    // The installation's worker stands there after a change of the mode too, but it cannot work.
    const own = draftInput(draftOf(worker({ accountId: null }), "token"), PROJECT, "token");
    expect([showsRegistered([worker({ accountId: null })], own), showsRegistered([worker({ accountId: null, ready: false })], own)]).toEqual([true, false]);
  });
});

describe("the configuration of the other machine", () => {
  const filled = (text: string) => BLANKS.reduce((json, blank) => json.replaceAll(blank, blank === "CONTROLLER_ADDRESS" ? "build.example.test:8443" : `srv-${blank.toLowerCase()}`), text);

  it("is one the worker starts with, once the blanks are filled in", () => {
    for (const mode of ["account", "token", "open"] as const) {
      const text = workerConfiguration(worker(), PROJECT, mode);
      for (const blank of BLANKS) expect(text.includes(blank), `${blank} in ${mode}`).toBe(mode !== "open" || blank !== "TOKEN_FILE");
      const parsed = remoteVerificationConfigSchema.safeParse(JSON.parse(filled(text)));
      if (mode !== "open") expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });

  it("is one entry for a machine that has a file, the same as in the whole", () => {
    const whole = JSON.parse(workerConfiguration(worker(), PROJECT, "token")) as { worker: { mappings: unknown[] } };
    expect(whole.worker.mappings).toEqual([JSON.parse(workerMapping(worker(), PROJECT))]);
  });

  it("is shown in pieces that make the same text, each blank on its own", () => {
    const text = workerConfiguration(worker(), PROJECT, "token");
    const pieces = withBlanks(text);
    expect(pieces.map(piece => piece.text).join("")).toBe(text);
    expect(pieces.flatMap(({ blank }) => blank ?? [])).toEqual([...BLANKS]);
  });
});
