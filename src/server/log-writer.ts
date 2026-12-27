import { constants, lstatSync, mkdirSync } from "node:fs";
import { open, opendir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

const MAX_FILE_BYTES = 5 * 1024 * 1024;

export interface LogWriter {
  controller(event: string, details?: Record<string, unknown>): void;
  project(projectId: string, line: string): void;
  openTest(runId: string): void;
  test(runId: string, line: string): void;
  finishTest(runId: string): Promise<void>;
  /** `isRetained` may wait (for database admission); a rejection fails the pass without deleting. */
  pruneTests(isRetained: (runId: string) => boolean | Promise<boolean>): Promise<void>;
  close(): Promise<void>;
}

class RotatingLogFile {
  private file: FileHandle | null = null;
  private size = 0;
  private pending: Promise<void> = Promise.resolve();
  private failure: unknown = null;
  /** A line without space may have been written in part: the next one starts on a line of its own. */
  private torn = false;
  private readonly queued: Array<{ content: string; bytes: number }> = [];
  private flushing = false;
  private closing: Promise<void> | null = null;

  /** `resumes`: lines that found no space are lost, and the log goes on with the next one. Any other failure ends it. */
  constructor(private readonly path: string, private readonly resumes = false) {}

  write(line: string): void {
    if (this.closing || (this.failure && !this.lostForSpace())) return;
    const content = `${new Date().toISOString()} ${line}\n`;
    this.queued.push({ content, bytes: Buffer.byteLength(content) });
    if (this.flushing) return;
    this.flushing = true;
    // One drain owns the queue. Bursts do not create a promise chain per line.
    this.pending = Promise.resolve().then(() => this.drain());
  }

  private lostForSpace(): boolean {
    return this.resumes && (this.failure as NodeJS.ErrnoException | null)?.code === "ENOSPC";
  }

  private async drain(): Promise<void> {
    while (this.queued.length) {
      try {
        while (this.queued.length) {
          // Taken before anything can fail: every attempt consumes a line, so a full disk never repeats one.
          const first = this.queued.shift()!;
          if (!this.file) {
            this.file = await open(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
            const { size } = await this.file.stat();
            this.torn &&= size > this.size;
            this.size = size;
          }
          if (this.size && this.size + first.bytes > MAX_FILE_BYTES) {
            await this.file.close();
            this.file = null;
            await rename(this.path, `${this.path}.1`);
            this.file = await open(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
            this.size = 0;
          }
          const batch = [first.content];
          let bytes = first.bytes;
          while (this.queued.length && bytes + this.queued[0].bytes <= 64 * 1024
            && this.size + bytes + this.queued[0].bytes <= MAX_FILE_BYTES) {
            const next = this.queued.shift()!;
            batch.push(next.content);
            bytes += next.bytes;
          }
          await this.file.writeFile(`${this.torn ? "\n" : ""}${batch.join("")}`);
          this.size += bytes;
          this.torn = false;
          this.failure = null;
        }
      } catch (error: unknown) {
        const code = (value: unknown) => (value as NodeJS.ErrnoException | null)?.code;
        const repeated = this.failure !== null && code(this.failure) === code(error);
        this.failure = error;
        if (!repeated) console.error(`Nie udało się zapisać logu ${this.path}: ${String(error)}`);
        if (!this.lostForSpace()) { this.queued.length = 0; break; }
        // The size is read again when the file is opened for the next line.
        this.torn = true;
        const file = this.file;
        this.file = null;
        await file?.close().catch(() => undefined);
      }
    }
    // Clear ownership in the same continuation as the final queue check.
    this.flushing = false;
  }

  close(): Promise<void> {
    this.closing ??= this.pending.then(async () => {
      try {
        await this.file?.close();
      } finally {
        this.file = null;
      }
      if (this.failure) throw this.failure;
    });
    return this.closing;
  }
}

export class FileLogWriter implements LogWriter {
  private readonly projectFiles = new Map<string, RotatingLogFile>();
  private readonly testFiles = new Map<string, RotatingLogFile>();
  private readonly controllerFile: RotatingLogFile;
  private readonly finishing = new Map<string, Promise<void>>();
  private pruning: Promise<void> | null = null;
  private pruneAgain = false;
  private closing: Promise<void> | null = null;

  constructor(private readonly directory: string) {
    mkdirSync(join(directory, "projects"), { recursive: true, mode: 0o700 });
    mkdirSync(join(directory, "tests"), { recursive: true, mode: 0o700 });
    if (!lstatSync(join(directory, "tests")).isDirectory()) throw new Error("Katalog logów testów musi być zwykłym katalogiem.");
    this.controllerFile = new RotatingLogFile(join(directory, "controller.log"), true);
    this.controller("controller.started");
  }

  controller(event: string, details: Record<string, unknown> = {}): void {
    if (this.closing) return;
    this.controllerFile.write(`${event} ${JSON.stringify(details)}`);
  }

  project(projectId: string, line: string): void {
    if (this.closing) return;
    const safeId = projectId.replaceAll(/[^a-zA-Z0-9_-]/g, "_");
    let file = this.projectFiles.get(safeId);
    if (!file) {
      file = new RotatingLogFile(join(this.directory, "projects", `${safeId}.log`));
      this.projectFiles.set(safeId, file);
    }
    file.write(line);
  }

  openTest(runId: string): void {
    if (this.closing || this.testFiles.has(runId) || this.finishing.has(runId)) return;
    if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error("Nieprawidłowy identyfikator logu testu.");
    this.testFiles.set(runId, new RotatingLogFile(join(this.directory, "tests", `${runId}.log`)));
  }

  test(runId: string, line: string): void {
    // Only enqueue opens logs. Late output after finalization cannot reopen one.
    this.testFiles.get(runId)?.write(line);
  }

  finishTest(runId: string): Promise<void> {
    const pending = this.finishing.get(runId);
    if (pending) return pending;
    const file = this.testFiles.get(runId);
    if (!file) return Promise.resolve();
    this.testFiles.delete(runId);
    const completion = file.close().finally(() => this.finishing.delete(runId));
    this.finishing.set(runId, completion);
    return completion;
  }

  pruneTests(isRetained: (runId: string) => boolean | Promise<boolean>): Promise<void> {
    if (this.closing) return Promise.resolve();
    this.pruneAgain = true;
    // Defer entry so even synchronous failures clear an already assigned promise.
    this.pruning ??= Promise.resolve().then(async () => {
      try {
        do {
          this.pruneAgain = false;
          const root = join(this.directory, "tests");
          if (!lstatSync(root).isDirectory()) throw new Error("Katalog logów testów musi być zwykłym katalogiem.");
          const entries = await opendir(root);
          for await (const entry of entries) {
            // Manager-generated UUIDs only; never follow symlinks or recurse.
            const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.log(?:\.1)?$/.exec(entry.name);
            if (!entry.isFile() || !match) continue;
            const id = match[1];
            const active = () => this.testFiles.has(id) || this.finishing.has(id);
            if (active() || await isRetained(id) || active()) continue;
            await unlink(join(root, entry.name)).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          }
        } while (this.pruneAgain);
      } finally {
        // Clear ownership in the same continuation as the final loop check.
        // A request before promise settlement must start a fresh scan.
        this.pruning = null;
      }
    });
    return this.pruning;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.controller("controller.stopped");
    this.closing = (async () => {
      const results = await Promise.allSettled([
        this.pruning,
        this.controllerFile.close(),
        ...[...this.projectFiles.values()].map((file) => file.close()),
        ...[...this.testFiles.keys()].map((id) => this.finishTest(id)),
        ...this.finishing.values(),
      ]);
      this.projectFiles.clear();
      const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, "Nie udało się zamknąć logów.");
    })();
    return this.closing;
  }
}

export const nullLogWriter: LogWriter = {
  controller: () => undefined,
  project: () => undefined,
  openTest: () => undefined,
  test: () => undefined,
  finishTest: async () => undefined,
  pruneTests: async () => undefined,
  close: async () => undefined,
};
