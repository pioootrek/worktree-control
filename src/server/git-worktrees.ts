import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";

import type { TestSourceObservation, Worktree } from "@/shared/contracts";

export type GitCommandPriority = "operational" | "background" | "remote";

interface AdmissionJob<T> {
  priority: GitCommandPriority;
  operation: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  dispose?: () => void;
  signal?: AbortSignal;
}

/** Git admission cannot take more work now: a true capacity limit, never a Git failure. Callers may retry. */
export class GitCommandCapacityError extends Error {
  constructor() {
    super("Kolejka poleceń Git jest zajęta. Spróbuj ponownie później.");
    this.name = "GitCommandCapacityError";
  }
}

export class GitCommandAdmission {
  private readonly operational: AdmissionJob<unknown>[] = [];
  private readonly background: AdmissionJob<unknown>[] = [];
  private readonly remote: AdmissionJob<unknown>[] = [];
  private readonly controllers = new Set<AbortController>();
  private running = 0;
  private remoteRunning = 0;
  private closed = false;

  constructor(
    private readonly limit = 4,
    private readonly maxQueued = 128,
    private readonly remoteLimit = 1,
  ) {}

  run<T>(priority: GitCommandPriority, operation: (signal: AbortSignal) => Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    if (this.closed) return Promise.reject(new Error("Obsługa poleceń Git jest zamknięta."));
    const queue = priority === "operational" ? this.operational
      : priority === "remote" ? this.remote : this.background;
    if (queue.length >= this.maxQueued) {
      return Promise.reject(new GitCommandCapacityError());
    }
    return new Promise<T>((resolve, reject) => {
      const job = { priority, operation, resolve, reject, signal: options.signal } as AdmissionJob<T>;
      const abort = () => {
        const index = queue.indexOf(job as AdmissionJob<unknown>);
        if (index < 0) return; // An admitted operation owns cleanup before its promise settles.
        queue.splice(index, 1);
        job.dispose?.();
        reject(options.signal!.reason);
      };
      job.dispose = () => options.signal?.removeEventListener("abort", abort);
      options.signal?.addEventListener("abort", abort, { once: true });
      queue.push(job as AdmissionJob<unknown>);
      this.pump();
    });
  }

  close(): void {
    this.closed = true;
    const error = new Error("Obsługa poleceń Git została zamknięta.");
    for (const job of [...this.operational.splice(0), ...this.remote.splice(0), ...this.background.splice(0)]) { job.dispose?.(); job.reject(error); }
    for (const controller of this.controllers) controller.abort();
  }

  private pump(): void {
    while (!this.closed && this.running < this.limit) {
      const job = this.operational.shift()
        ?? (this.remoteRunning < this.remoteLimit ? this.remote.shift() : undefined)
        ?? this.background.shift();
      if (!job) return;
      job.dispose?.();
      this.running += 1;
      if (job.priority === "remote") this.remoteRunning += 1;
      const controller = new AbortController();
      this.controllers.add(controller);
      void job.operation(job.signal ? AbortSignal.any([controller.signal, job.signal]) : controller.signal).then(job.resolve, job.reject).finally(() => {
        this.controllers.delete(controller);
        this.running -= 1;
        if (job.priority === "remote") this.remoteRunning -= 1;
        this.pump();
      });
    }
  }
}

function execute(
  executable: string,
  args: string[],
  options: { encoding: BufferEncoding; timeout: number; maxBuffer?: number; signal: AbortSignal },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout) });
    });
  });
}

/** What Git knows about one local branch. Null means Git did not answer, never "no". */
export interface BranchFacts {
  lastCommitAt: string | null;
  /** Whether the branch is merged into `mergedInto`; false for the default branch itself. */
  merged: boolean | null;
  mergedInto: string | null;
  isDefaultBranch: boolean | null;
}

export interface GitWorktreeReader {
  canonicalRepositoryPath(path: string): Promise<string>;
  list(repositoryPath: string, options?: { priority?: GitCommandPriority }): Promise<Worktree[]>;
  observe(worktreePath: string, options?: GitObservationOptions): Promise<TestSourceObservation>;
  /** Tests current Git rules, including paths that do not exist yet. Batches are bounded. */
  checkIgnoredPaths?(worktreePath: string, paths: string[], signal?: AbortSignal): Promise<string[]>;
  close?(): void;
}
export interface GitObservationOptions {
  signal?: AbortSignal;
  /** Trusted queue-owned execution, used when observation is part of remote preparation. */
  execute?: (args: string[], signal: AbortSignal) => Promise<string>;
}
export function parseWorktreePorcelain(output: string): Omit<Worktree, "dirty">[] {
  const records = output.split("\0\0").filter(Boolean);
  return records.flatMap((record) => {
    const lines = record.split("\0").filter(Boolean);
    const fields = new Map<string, string>();
    const flags = new Set<string>();
    for (const line of lines) {
      const separator = line.indexOf(" ");
      if (separator === -1) flags.add(line);
      else fields.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const path = fields.get("worktree");
    const head = fields.get("HEAD");
    if (!path || !head || flags.has("bare")) return [];
    const branchRef = fields.get("branch");
    return [{
      path,
      head,
      shortHead: head.slice(0, 8),
      branch: branchRef?.replace(/^refs\/heads\//, "") ?? null,
      detached: flags.has("detached"),
      locked: fields.has("locked") || flags.has("locked"),
      prunable: fields.has("prunable") || flags.has("prunable"),
    }];
  });
}

export class SystemGitWorktreeReader implements GitWorktreeReader {
  constructor(private readonly admission = new GitCommandAdmission()) {}

  async canonicalRepositoryPath(path: string): Promise<string> {
    const canonicalInput = await realpath(path);
    try {
      const { stdout } = await this.admission.run("operational", (signal) => execute(
        "git", ["-C", canonicalInput, "rev-parse", "--show-toplevel"],
        { encoding: "utf8", timeout: 5000, signal },
      ));
      return realpath(stdout.trim());
    } catch {
      throw new Error("Wybrana ścieżka nie jest repozytorium Git.");
    }
  }

  async list(repositoryPath: string, options: { priority?: GitCommandPriority } = {}): Promise<Worktree[]> {
    const priority = options.priority ?? "operational";
    const worktrees = await this.listTrees(repositoryPath, { priority });
    return Promise.all(worktrees.map(async (worktree) => {
      let dirty = false;
      let statusError: string | undefined;
      try {
        dirty = await this.worktreeDirty(worktree.path, { priority });
      } catch {
        dirty = true;
        statusError = "Nie udało się odczytać stanu worktree.";
      }
      return { ...worktree, dirty, ...(statusError ? { statusError } : {}) };
    }));
  }

  /**
   * The repository's worktrees from one `git worktree list`, parsed, without a
   * status read per tree. A caller that bounds the status work chooses which
   * trees to pass to {@link worktreeDirty}. The signal leaves the admission
   * queue or stops the running Git process.
   */
  async listTrees(repositoryPath: string, options: { priority?: GitCommandPriority; signal?: AbortSignal } = {}): Promise<Omit<Worktree, "dirty">[]> {
    const { stdout } = await this.admission.run(options.priority ?? "operational", (signal) => execute(
      "git", ["-C", repositoryPath, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", timeout: 8000, maxBuffer: 2 * 1024 * 1024, signal },
    ), { signal: options.signal });
    return parseWorktreePorcelain(stdout);
  }

  /** Whether one worktree has changes, from `git status`. Rejects when Git cannot answer, including on admission capacity. */
  async worktreeDirty(worktreePath: string, options: { priority?: GitCommandPriority; signal?: AbortSignal } = {}): Promise<boolean> {
    const { stdout } = await this.admission.run(options.priority ?? "operational", (signal) => execute(
      "git", ["-C", worktreePath, "status", "--porcelain", "--untracked-files=normal"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, signal },
    ), { signal: options.signal });
    return stdout.length > 0;
  }

  /**
   * The facts of every local branch, by branch name, from at most three bounded
   * `git` reads of the whole repository. Rejects when the branches cannot be
   * listed. When the default branch or the merged set cannot be read, those facts
   * stay null.
   */
  async branchFacts(repositoryPath: string, options: { signal?: AbortSignal } = {}): Promise<ReadonlyMap<string, BranchFacts>> {
    const read = async (args: string[]) => (await this.admission.run("operational", (signal) => execute(
      "git", ["-C", repositoryPath, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024, signal },
    ), { signal: options.signal })).stdout.trim();
    const facts = new Map<string, BranchFacts>();
    const refs = await read(["for-each-ref", "--format=%(refname:lstrip=2)%09%(committerdate:iso-strict)", "refs/heads/"]);
    for (const row of refs.split("\n").filter(Boolean)) {
      const [branch, date] = row.split("\t");
      facts.set(branch, { lastCommitAt: date || null, merged: null, mergedInto: null, isDefaultBranch: null });
    }
    try {
      const target = await read(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).then(
        (ref) => ref.replace(/^refs\/remotes\/origin\//, ""),
        (error: { code?: unknown }) => {
          // Exit code 1 says that no remote names a default branch. Any other failure leaves it unknown.
          if (error.code !== 1) throw error;
          return ["main", "master"].find((branch) => facts.has(branch));
        });
      if (!target) return facts;
      const targetRef = facts.has(target) ? `refs/heads/${target}` : `refs/remotes/origin/${target}`;
      const merged = new Set((await read(["for-each-ref", `--merged=${targetRef}`, "--format=%(refname:lstrip=2)", "refs/heads/"])).split("\n"));
      for (const [branch, fact] of facts) {
        const isDefaultBranch = branch === target;
        facts.set(branch, { ...fact, mergedInto: target, merged: !isDefaultBranch && merged.has(branch), isDefaultBranch });
      }
    } catch { /* The default branch and the merge state stay unknown. */ }
    return facts;
  }

  async observe(worktreePath: string, options: GitObservationOptions = {}): Promise<TestSourceObservation> {
    const observedAt = new Date().toISOString();
    try {
      const canonical = await realpath(worktreePath);
      const read = (args: string[]) => this.admission.run("operational", async (signal) => options.execute
        ? { stdout: await options.execute(["-C", canonical, ...args], signal) }
        : execute("git", ["-C", canonical, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024, signal }), { signal: options.signal });
      const optionalRead = async (args: string[], fallback: string) => {
        try {
          return (await read(args)).stdout;
        } catch (error) {
          if ((error as { code?: string | number }).code === 1 || (error as { exitCode?: number }).exitCode === 1) return fallback;
          throw error;
        }
      };
      const before = (await read(["rev-parse", "HEAD"])).stdout.trim();
      const branch = (await optionalRead(["symbolic-ref", "--quiet", "--short", "HEAD"], "")).trim() || null;
      const status = (await read(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])).stdout;
      const indexFlags = (await read(["ls-files", "-v", "-z"])).stdout.split("\0").filter(Boolean);
      const sparse = (await optionalRead(["config", "--bool", "core.sparseCheckout"], "false")).trim() === "true";
      const after = (await read(["rev-parse", "HEAD"])).stdout.trim();
      const records = status.split("\0").filter(Boolean).sort();
      const unsupportedIndex = indexFlags.some((record) => record.startsWith("S ") || /^[a-z] /.test(record));
      const complete = before === after && !sparse && !unsupportedIndex;
      const errorCode = before !== after ? "unstable_head" : sparse ? "sparse_checkout_unsupported" : unsupportedIndex ? "index_flags_unsupported" : null;
      return { observedAt, head: after || null, branch, dirty: records.length > 0, statusDigest: createHash("sha256").update(records.join("\0")).digest("hex"), statusEntries: records.length, complete, errorCode };
    } catch (error) {
      if (options.signal?.aborted || (error as { cleanupUnconfirmed?: boolean }).cleanupUnconfirmed) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      return { observedAt, head: null, branch: null, dirty: null, statusDigest: null, statusEntries: null, complete: false, errorCode: code === "ENOENT" ? "missing_worktree" : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "status_limit_exceeded" : "source_observation_failed" };
    }
  }

  async checkIgnoredPaths(worktreePath: string, paths: string[], cancellation?: AbortSignal): Promise<string[]> {
    if (paths.length === 0) return [];
    const input = `${paths.join("\0")}\0`;
    if (paths.length > 128 || Buffer.byteLength(input) > 512 * 1024 || paths.some((path) => path.includes("\0"))) {
      throw new Error("Git ignore query exceeds its bounds.");
    }
    return this.admission.run("operational", (signal) => new Promise<string[]>((resolve, reject) => {
      const child = execFile("git", ["-C", worktreePath, "check-ignore", "--stdin", "-z"],
        { encoding: "utf8", timeout: 5000, maxBuffer: 512 * 1024, signal }, (error, stdout) => {
          if (error && error.code !== 1) reject(error);
          else resolve(String(stdout).split("\0").filter(Boolean));
        });
      // An early Git error can close stdin; the exit callback owns the result.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }), { signal: cancellation });
  }

  close(): void {
    this.admission.close();
  }
}
