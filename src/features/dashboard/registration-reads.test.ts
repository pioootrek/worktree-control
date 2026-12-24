import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { ProjectReadError } from "@/features/projects/project-reads-client";
import type { RefreshReadOptions } from "@/features/projects/read-outcome";
import type { DiscoveredWorktree, RegistrationWorktrees } from "@/shared/contracts/operations";
import { keepPermitted, MAX_SHOWN_WORKTREES, readDetails, readStorage, readWorktrees } from "./registration-reads";
import { sessionAccess } from "./session-access";

type Page = Partial<RegistrationWorktrees>;
const mocked = vi.hoisted(() => ({
  worktrees: (() => undefined) as (id: string, after: string | undefined) => unknown,
  details: (() => undefined) as (projectId: string) => unknown,
  storage: (() => undefined) as (paths: string[]) => unknown,
}));

vi.mock("@/features/projects/project-reads-client", async importOriginal => ({
  ...(await importOriginal<typeof import("@/features/projects/project-reads-client")>()),
  registrationWorktrees: async (_credential: unknown, id: string, options: { after?: string }) => mocked.worktrees(id, options.after),
  projectRegistrations: async (_credential: unknown, projectId: string) => mocked.details(projectId),
  systemOperation: async (_credential: unknown, _operation: string, input: { worktreePaths: string[] }) => mocked.storage(input.worktreePaths),
}));

const options: RefreshReadOptions = {
  credential: { kind: "open" }, tab: {} as TabCoordination, signal: new AbortController().signal,
  fatal: cause => cause instanceof ProjectReadError && cause.status === 401,
};
const trees = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ path: `/w/${from + index}`, dirty: false }) as DiscoveredWorktree);
const page = (answer: Page): RegistrationWorktrees => ({ registrationId: "web", discovery: "complete", worktrees: [], worktreesTruncated: false, ...answer }) as RegistrationWorktrees;
const changed = new ProjectReadError(409, "resource_changed", "conflict");

/** Answers page by page and returns the trees each page was asked to continue after. */
function answerPages(...pages: Array<RegistrationWorktrees | ProjectReadError>) {
  const asked: Array<string | undefined> = [];
  mocked.worktrees = (_id, after) => {
    asked.push(after);
    const next = pages.shift();
    if (next === undefined) throw new Error("No further page.");
    if (next instanceof ProjectReadError) throw next;
    return next;
  };
  return asked;
}

beforeEach(() => {
  mocked.worktrees = mocked.details = mocked.storage = () => { throw new Error("Unexpected read."); };
});

describe("readWorktrees", () => {
  it("follows a truncated listing and is partial when any page was", async () => {
    const asked = answerPages(page({ worktrees: trees(0, 2), worktreesTruncated: true, discovery: "partial" }), page({ worktrees: trees(2, 1) }));
    expect(await readWorktrees("web", options)).toEqual({ ok: true, value: page({ discovery: "partial", worktrees: trees(0, 3) }) });
    expect(asked).toEqual([undefined, "/w/1"]);
  });

  it("stops at the bound and says that more trees exist", async () => {
    let calls = 0;
    mocked.worktrees = () => page({ worktrees: trees(64 * calls++, 64), worktreesTruncated: true });
    const read = await readWorktrees("web", options);
    expect(read).toMatchObject({ ok: true, value: { worktreesTruncated: true } });
    expect([read.ok && read.value.worktrees.length, calls]).toEqual([MAX_SHOWN_WORKTREES, MAX_SHOWN_WORKTREES / 64]);
  });

  it("does not follow a page that brings nothing new", async () => {
    const asked = answerPages(page({ worktrees: trees(0, 1), worktreesTruncated: true }), page({ worktrees: trees(0, 1), worktreesTruncated: true }));
    expect(await readWorktrees("web", options)).toMatchObject({ ok: true, value: { worktreesTruncated: true, worktrees: trees(0, 1) } });
    expect(asked).toHaveLength(2);
  });

  it("starts over once when the tree it continues after is gone", async () => {
    const asked = answerPages(page({ worktrees: trees(0, 2), worktreesTruncated: true }), changed, page({ worktrees: trees(0, 1) }));
    expect(await readWorktrees("web", options)).toEqual({ ok: true, value: page({ worktrees: trees(0, 1) }) });
    expect(asked).toEqual([undefined, "/w/1", undefined]);
    answerPages(changed, changed);
    expect(await readWorktrees("web", options)).toMatchObject({ ok: false });
  });

  it("answers an unavailable page as an unavailable listing, never as the trees read before it", async () => {
    answerPages(page({ worktrees: trees(0, 2), worktreesTruncated: true }), page({ discovery: "unavailable" }));
    expect(await readWorktrees("web", options)).toEqual({ ok: true, value: page({ discovery: "unavailable" }) });
  });

  it("rejects for a refused credential", async () => {
    const refused = new ProjectReadError(401, "invalid_credential", "unauthenticated");
    answerPages(refused);
    await expect(readWorktrees("web", options)).rejects.toBe(refused);
  });
});

describe("readDetails", () => {
  it("keeps each project's failure beside the others' answers and reads at most four at once", async () => {
    let active = 0, peak = 0;
    mocked.details = async projectId => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 0));
      active -= 1;
      if (projectId === "k2") throw new ProjectReadError(403, "permission_denied", "forbidden");
      return { projectId };
    };
    const projects = Array.from({ length: 9 }, (_, index) => `k${index}`);
    const results = await readDetails(projects, options);
    expect(peak).toBe(4);
    expect(results.get("k2")).toEqual({ ok: false, failure: "access" });
    expect(projects.filter(id => results.get(id)?.ok)).toHaveLength(8);
  });
});

describe("readStorage", () => {
  it("names every tree, at most 64 a request", async () => {
    const asked: number[] = [];
    mocked.storage = paths => { asked.push(paths.length); return { snapshots: paths.map(worktreePath => ({ worktreePath })) }; };
    const paths = trees(0, 70).map(tree => tree.path);
    expect(await readStorage("web", paths, options)).toEqual({ ok: true, value: paths.map(worktreePath => ({ worktreePath })) });
    expect(asked).toEqual([64, 6]);
  });
});

describe("keepPermitted", () => {
  const shown = {
    project: { id: "web", repositoryPath: "/repo" }, runtime: { phase: "failed", failure: { code: "process_exit", details: "output" } }, worktrees: trees(0, 1), configuration: { launchPreset: "godot-web" }, configurationFailure: "busy",
    godotWeb: { configured: true, config: { preset: "Web" }, export: { state: "failed", lastFailure: { code: "export_failed", message: "output" } } }, godotWebFailure: null, storage: [{ worktreePath: "/w/0" }], storageFailure: "busy",
    presets: { worktrees: [] }, presetsFailure: "busy", tests: { runs: [], failure: "busy", truncated: true },
  } as unknown as ConfiguredSnapshot;
  const parents = new Map([["web", "p-web"]]) as unknown as Parameters<typeof sessionAccess>[1];
  const access = (...permissions: string[]) =>
    sessionAccess({ fullAuthority: false, installationPermissions: [], projectsTruncated: false, projects: [{ projectId: "p-web", permissions }] } as unknown as Parameters<typeof sessionAccess>[0], parents);

  it("drops what a lost permission had shown, without a failure in its place, and nothing else", () => {
    expect(keepPermitted(shown, access("project:read"))).toEqual({
      ...shown, project: { id: "web", repositoryPath: null }, runtime: { phase: "failed", failure: { code: "process_exit" } }, configuration: null, configurationFailure: null, godotWeb: null, godotWebFailure: null, storage: [], storageFailure: null, presets: null, presetsFailure: null,
      tests: { runs: null, failure: null, truncated: false },
    });
    expect(keepPermitted(shown, access("project:read", "storage:read"))).toMatchObject({ storage: shown.storage, storageFailure: "busy", configuration: null });
    expect(keepPermitted(shown, access("project:read", "config:read")).godotWeb).toEqual({
      configured: true, config: { preset: "Web" }, export: { state: "failed", lastFailure: { code: "export_failed" } },
    });
    expect(keepPermitted(shown, access("project:read", "config:read", "logs:read", "storage:read", "tests:read"))).toEqual(shown);
    expect(keepPermitted(shown, sessionAccess(null, parents))).toEqual(shown);
  });
});
