import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitCommandAdmission, parseWorktreePorcelain, SystemGitWorktreeReader } from "./git-worktrees";

describe("SystemGitWorktreeReader.branchFacts", () => {
  function repository() {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-branches-"));
    const reader = new SystemGitWorktreeReader();
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, ...args], { stdio: "pipe" });
    git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
    git("commit", "--allow-empty", "-m", "initial");
    return { directory, reader, git, close() { reader.close(); rmSync(directory, { recursive: true, force: true }); } };
  }

  it("reports commit dates and the merge state against the default branch, which is never merged itself", async () => {
    const { directory, reader, git, close } = repository();
    try {
      git("branch", "finished"); git("checkout", "-q", "-b", "open"); git("commit", "--allow-empty", "-m", "new work");
      // A tag with a branch's name does not hide the branch.
      git("tag", "main", "main");
      const facts = await reader.branchFacts(directory);
      expect(facts.get("main")).toEqual({ isDefaultBranch: true, merged: false, mergedInto: "main", lastCommitAt: expect.any(String) });
      expect(facts.get("finished")).toEqual({ isDefaultBranch: false, merged: true, mergedInto: "main", lastCommitAt: expect.any(String) });
      expect(facts.get("open")).toMatchObject({ isDefaultBranch: false, merged: false });
    } finally { close(); }
  });

  it("follows the remote's default branch, and leaves it and the merge state unknown when Git cannot name or read it", async () => {
    const { directory, reader, git, close } = repository();
    const unknown = { isDefaultBranch: null, merged: null, mergedInto: null };
    try {
      git("branch", "develop");
      git("update-ref", "refs/remotes/origin/develop", "main");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
      expect((await reader.branchFacts(directory)).get("develop")).toMatchObject({ isDefaultBranch: true, merged: false, mergedInto: "develop" });
      // The named default branch exists nowhere: `main` is not presented as an ordinary branch.
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
      expect((await reader.branchFacts(directory)).get("main")).toMatchObject({ ...unknown, lastCommitAt: expect.any(String) });
      git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      git("branch", "-m", "main", "trunk");
      expect((await reader.branchFacts(directory)).get("trunk")).toMatchObject(unknown);
      await expect(reader.branchFacts(join(directory, "missing"))).rejects.toThrow();
    } finally { close(); }
  });
});

describe("parseWorktreePorcelain", () => {
  it("parses branches, detached worktrees, and flags from nul-delimited output", () => {
    const output = [
      "worktree /code/app",
      "HEAD 0123456789abcdef",
      "branch refs/heads/main",
      "",
      "worktree /code/app-feature",
      "HEAD fedcba9876543210",
      "detached",
      "locked maintenance",
      "",
    ].join("\0");

    expect(parseWorktreePorcelain(output)).toEqual([
      {
        path: "/code/app",
        head: "0123456789abcdef",
        shortHead: "01234567",
        branch: "main",
        detached: false,
        locked: false,
        prunable: false,
      },
      {
        path: "/code/app-feature",
        head: "fedcba9876543210",
        shortHead: "fedcba98",
        branch: null,
        detached: true,
        locked: true,
        prunable: false,
      },
    ]);
  });
});

describe("GitCommandAdmission", () => {
  it("bounds execution and admits operational validation before queued display work", async () => {
    const admission = new GitCommandAdmission(1, 1);
    const order: string[] = [];
    let release!: () => void;
    const first = admission.run("background", async () => {
      order.push("background-running");
      await new Promise<void>((resolve) => { release = resolve; });
      return "first";
    });
    const second = admission.run("background", async () => { order.push("background-queued"); return "second"; });
    const operational = admission.run("operational", async () => { order.push("operational"); return "operational"; });
    release();
    await expect(first).resolves.toBe("first");
    await expect(operational).resolves.toBe("operational");
    await expect(second).resolves.toBe("second");
    expect(order).toEqual(["background-running", "operational", "background-queued"]);
    admission.close();
  });

  it("rejects excess queued work and aborts an owned command on close", async () => {
    const admission = new GitCommandAdmission(1, 1);
    const running = admission.run("background", (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const queued = admission.run("background", async () => undefined);
    await expect(admission.run("background", async () => undefined)).rejects.toThrow("Kolejka poleceń Git");
    admission.close();
    await expect(running).rejects.toThrow("aborted");
    await expect(queued).rejects.toThrow("zamknięta");
  });

  it("reserves capacity for local operations while serializing remote fetches", async () => {
    const admission = new GitCommandAdmission(2, 2, 1);
    const order: string[] = [];
    let releaseRemote!: () => void;
    const firstRemote = admission.run("remote", async () => {
      order.push("remote-running");
      await new Promise<void>((resolve) => { releaseRemote = resolve; });
    });
    const secondRemote = admission.run("remote", async () => { order.push("remote-queued"); });
    const operational = admission.run("operational", async () => { order.push("operational"); });

    await operational;
    expect(order).toEqual(["remote-running", "operational"]);
    releaseRemote();
    await Promise.all([firstRemote, secondRemote]);
    expect(order).toEqual(["remote-running", "operational", "remote-queued"]);
    admission.close();
  });
});

describe("SystemGitWorktreeReader.observe", () => {
  it("records bounded clean and dirty status evidence without paths", async () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-source-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main", directory]);
      execFileSync("git", ["-C", directory, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", directory, "config", "user.name", "Test"]);
      writeFileSync(join(directory, "tracked.txt"), "one\n");
      execFileSync("git", ["-C", directory, "add", "tracked.txt"]);
      execFileSync("git", ["-C", directory, "commit", "-qm", "fixture"]);
      const reader = new SystemGitWorktreeReader();
      const clean = await reader.observe(directory);
      writeFileSync(join(directory, "tracked.txt"), "two\n");
      writeFileSync(join(directory, "untracked.txt"), "new\n");
      const dirty = await reader.observe(directory);
      expect(clean).toMatchObject({ branch: "main", dirty: false, statusEntries: 0, complete: true, errorCode: null });
      expect(dirty).toMatchObject({ head: clean.head, branch: "main", dirty: true, statusEntries: 2, complete: true, errorCode: null });
      expect(dirty.statusDigest).not.toBe(clean.statusDigest);
      expect(JSON.stringify(dirty)).not.toContain("tracked.txt");
      reader.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});


describe("SystemGitWorktreeReader.checkIgnoredPaths", () => {
  it("checks absent paths, nested rules and negation while preserving tracked files", async () => {
    const root = mkdtempSync(join(tmpdir(), "wtc-ignore-rules-"));
    const reader = new SystemGitWorktreeReader();
    try {
      execFileSync("git", ["init", "-q", root]);
      mkdirSync(join(root, "game"));
      writeFileSync(join(root, ".gitignore"), "/reports/\n*.log\n!keep.log\n");
      writeFileSync(join(root, "game/.gitignore"), "*.generated\n");
      writeFileSync(join(root, "tracked.log"), "source");
      execFileSync("git", ["-C", root, "add", "-f", "tracked.log"]);
      const paths = ["reports", "reports/export.log", "new.log", "keep.log", "tracked.log", "game/a.generated", "game/scene.tscn", "odd\nname.log"];
      expect(await reader.checkIgnoredPaths(root, paths)).toEqual(["reports/export.log", "new.log", "game/a.generated", "odd\nname.log"]);
      // A trailing slash identifies directories before they exist. Live rename events use existing dirs.
      expect(await reader.checkIgnoredPaths(root, ["reports/"])).toEqual(["reports/"]);
      mkdirSync(join(root, "reports"));
      expect(await reader.checkIgnoredPaths(root, ["reports"])).toEqual(["reports"]);
      writeFileSync(join(root, ".gitignore"), "");
      expect(await reader.checkIgnoredPaths(root, ["new.log", "keep.log"])).toEqual([]);
      await expect(reader.checkIgnoredPaths(root, Array(129).fill("file"))).rejects.toThrow("bounds");
    } finally { reader.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
