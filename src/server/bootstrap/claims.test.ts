import { describe, expect, it } from "vitest";
import { GitCommandAdmission } from "@/server/git-worktrees";
import { claimOperations, claimPorts, type ClaimPortOptions } from "./claims";

/**
 * D3-4a, review finding 04: the preparation of `claim.acquire` in the
 * unmounted claim adapter (`./claims`), over a store double and Git fakes.
 * The Git listing runs through the controller's real `GitCommandAdmission`,
 * so "queued" and "running" are the admission's own states. The preparation
 * reads one `git worktree list` (`listTrees`) under the request's signal,
 * never a status read per tree and never the claim slot store.
 */
type Store = Parameters<typeof claimPorts>[0];
type Git = ClaimPortOptions["git"];

const REG = "reg-a1", REPO = "/synthetic/repo", WORKTREE = "/synthetic/repo/.worktrees/feature";
const request = { registrationId: REG, worktreePath: WORKTREE };
const cancelled = { category: "unavailable", reason: "request_cancelled", retry: "retry" };

const tree = (path: string, prunable = false) => ({ path, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

/** A store double: the registration row only. Every claim slot or project directory read is recorded and fails. */
function storeDouble() {
  const calls: string[] = [];
  const store = {
    getProject(id: string) {
      calls.push(`getProject:${id}`);
      return id === REG ? { id, repositoryPath: REPO } : null;
    },
    claimSlots() { calls.push("claimSlots"); throw new Error("claim slot store touched"); },
    projectDirectoryReader() { calls.push("projectDirectoryReader"); throw new Error("project directory touched"); },
  };
  return { store: store as unknown as Store, calls };
}

/**
 * Git over a real admission: `listTrees` queues `answer` under the caller's
 * signal, as `SystemGitWorktreeReader.listTrees` does. Any status read or
 * full listing is recorded and rejects.
 */
function gitOver(admission: GitCommandAdmission, answer: (signal: AbortSignal) => Promise<readonly unknown[]>) {
  const calls = { listTrees: [] as Array<{ path: string; signal: AbortSignal }>, started: [] as AbortSignal[], worktreeDirty: 0, list: 0 };
  const git = {
    listTrees(path: string, options: { signal: AbortSignal }) {
      calls.listTrees.push({ path, signal: options.signal });
      return admission.run("operational", signal => { calls.started.push(signal); return answer(signal); }, { signal: options.signal });
    },
    worktreeDirty() { calls.worktreeDirty += 1; return Promise.reject(new Error("status read")); },
    list() { calls.list += 1; return Promise.reject(new Error("full listing")); },
  };
  return { git: git as Git, calls };
}

/** A listing that never answers on its own and rejects with the signal's reason when it aborts, as the Git child process does. */
const untilAborted = (signal: AbortSignal) => new Promise<readonly unknown[]>((_, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a refusal");
}

describe("claim adapter: acquisition preparation", () => {
  it("decides on one worktree listing: the exact path of a tree Git does not report as prunable, with no status read and no claim write", async () => {
    const answers: Array<readonly unknown[]> = [
      [tree("/synthetic/repo"), tree(WORKTREE)],
      [tree("/synthetic/repo"), tree(WORKTREE, true)],
      [tree(`${WORKTREE}/`), tree(`${WORKTREE}-2`), tree(WORKTREE.toUpperCase())],
      [],
    ];
    const verdicts: boolean[] = [];
    for (const listing of answers) {
      const { store, calls: storeCalls } = storeDouble();
      const { git, calls } = gitOver(new GitCommandAdmission(), async () => listing);
      const prepared = await claimPorts(store, { git }).prepare(request, new AbortController().signal);
      verdicts.push(prepared.worktreeAvailable);
      expect(calls.listTrees.map(call => call.path)).toEqual([REPO]);
      expect({ worktreeDirty: calls.worktreeDirty, list: calls.list }).toEqual({ worktreeDirty: 0, list: 0 });
      expect(storeCalls).toEqual([`getProject:${REG}`]);
      // The lease holds nothing of the store or of Git, so giving it back is a no-op the runner may call once.
      expect(prepared.release()).toBeUndefined();
    }
    expect(verdicts).toEqual([true, false, false, false]);
  });

  it("lists under a signal of its own when the request has none, and answers a missing registration without Git", async () => {
    const { store } = storeDouble();
    const { git, calls } = gitOver(new GitCommandAdmission(), async () => [tree(WORKTREE)]);
    expect((await claimPorts(store, { git }).prepare(request, undefined)).worktreeAvailable).toBe(true);
    expect(calls.listTrees).toHaveLength(1);
    expect(calls.listTrees[0]!.signal.aborted).toBe(false);
    const missing = await claimPorts(store, { git }).prepare({ registrationId: "reg-gone", worktreePath: WORKTREE }, undefined);
    expect(missing.worktreeAvailable).toBe(false);
    expect(calls.listTrees).toHaveLength(1);
  });

  it("stops a listing still queued behind other Git work when the request aborts, and the queued command never starts", async () => {
    const admission = new GitCommandAdmission(1);
    let unblock!: () => void;
    const blocker = admission.run("operational", () => new Promise<void>(resolve => { unblock = resolve; }));
    const { store, calls: storeCalls } = storeDouble();
    const { git, calls } = gitOver(admission, async () => [tree(WORKTREE)]);
    const controller = new AbortController();
    const preparing = claimPorts(store, { git }).prepare(request, controller.signal);
    await settle();
    expect(calls.listTrees).toHaveLength(1);
    expect(calls.started).toEqual([]);
    controller.abort();
    expect(await refusal(preparing)).toMatchObject(cancelled);
    // The aborted job left the queue: Git capacity is given back, and the listing never runs.
    unblock();
    await blocker;
    expect(await admission.run("operational", async () => "next")).toBe("next");
    expect(calls.started).toEqual([]);
    expect({ worktreeDirty: calls.worktreeDirty, list: calls.list }).toEqual({ worktreeDirty: 0, list: 0 });
    expect(storeCalls).toEqual([`getProject:${REG}`]);
  });

  it("stops a running listing when the request aborts: the command's own signal aborts and its slot is free again", async () => {
    const admission = new GitCommandAdmission(1);
    const { store, calls: storeCalls } = storeDouble();
    const { git, calls } = gitOver(admission, untilAborted);
    const controller = new AbortController();
    const preparing = claimPorts(store, { git }).prepare(request, controller.signal);
    await settle();
    expect(calls.started).toHaveLength(1);
    expect(calls.started[0]!.aborted).toBe(false);
    controller.abort();
    expect(await refusal(preparing)).toMatchObject(cancelled);
    expect(calls.started[0]!.aborted).toBe(true);
    // With a limit of one, a further command runs only if the aborted one released its slot.
    expect(await admission.run("operational", async () => "next")).toBe("next");
    expect({ worktreeDirty: calls.worktreeDirty, list: calls.list }).toEqual({ worktreeDirty: 0, list: 0 });
    expect(storeCalls).toEqual([`getProject:${REG}`]);
  });

  it("refuses an already aborted request before any read", async () => {
    const { store, calls: storeCalls } = storeDouble();
    const { git, calls } = gitOver(new GitCommandAdmission(), async () => [tree(WORKTREE)]);
    const controller = new AbortController();
    controller.abort();
    expect(await refusal(claimPorts(store, { git }).prepare(request, controller.signal))).toMatchObject(cancelled);
    expect(storeCalls).toEqual([]);
    expect(calls.listTrees).toEqual([]);
  });

  it("keeps a listing failure without an abort a retryable discovery failure, and a malformed listing internal", async () => {
    for (const failure of [new Error("git failed"), "not an error"]) {
      const { store } = storeDouble();
      const { git } = gitOver(new GitCommandAdmission(), () => Promise.reject(failure));
      expect(await refusal(claimPorts(store, { git }).prepare(request, new AbortController().signal)))
        .toMatchObject({ category: "unavailable", reason: "worktree_discovery_failed", retry: "retry" });
    }
    const { store } = storeDouble();
    const { git } = gitOver(new GitCommandAdmission(), async () => ({ length: 1, 0: tree(WORKTREE) }) as unknown as readonly unknown[]);
    expect(await refusal(claimPorts(store, { git }).prepare(request, undefined))).toMatchObject({ category: "internal", reason: "invalid_worktree_listing" });
  });

  // Operation-to-adapter forwarding only: the signal is handed to the definition directly, so this does not show that the runner
  // forwards its own signal (the runner's side is covered in runner.claim-acquire.test.ts).
  it("forwards the signal given to the acquisition's preparation to the listing, and gives no lease after an abort", async () => {
    const { store, calls: storeCalls } = storeDouble();
    const { git, calls } = gitOver(new GitCommandAdmission(1), untilAborted);
    const acquire = claimOperations(store, { git })["claim.acquire"];
    const input = acquire.parse({ registrationId: REG, worktreePath: WORKTREE });
    const controller = new AbortController();
    const preparing = acquire.acquire!(input, controller.signal);
    await settle();
    expect(calls.listTrees).toHaveLength(1);
    expect(calls.listTrees[0]!.signal).toBe(controller.signal);
    controller.abort();
    expect(await refusal(preparing)).toMatchObject(cancelled);
    expect(calls.started[0]!.aborted).toBe(true);
    expect(storeCalls).toEqual([`getProject:${REG}`]);
  });

  it("refuses a Git reader without listTrees at construction", () => {
    const { store } = storeDouble();
    expect(() => claimPorts(store, { git: { list: async () => [] } as unknown as Git })).toThrow(TypeError);
  });
});
