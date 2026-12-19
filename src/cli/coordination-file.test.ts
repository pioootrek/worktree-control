import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OPERATOR_SESSION_FILE_LIMIT, OPERATOR_SESSION_FILE_NAME, OPERATOR_SESSION_GUARD_NAME, OperatorSessionFileError,
  readOperatorSession, removeOperatorSession, saveOperatorSession, type OperatorSessionFile, type OperatorSessionFileErrorCode,
} from "./coordination-file";

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));
const real = { linkSync: fs.linkSync, openSync: fs.openSync, unlinkSync: fs.unlinkSync, lstatSync: fs.lstatSync };

const ID = "0f8b8a3e-1c2d-4e5f-9a6b-7c8d9e0f1a2b";
const OTHER = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SECRET_HEX = "5a".repeat(32);
const session = (id = ID, overrides: Record<string, unknown> = {}): OperatorSessionFile =>
  ({ sessionId: id, secret: `wcs_${id}_${SECRET_HEX}`, installationId: "c".repeat(64), mode: "token", policyGeneration: 3, ...overrides }) as OperatorSessionFile;
const canonical = (s: OperatorSessionFile) =>
  `{"format":"worktree-control-operator-session","version":1,"sessionId":"${s.sessionId}","secret":"${s.secret}",`
  + `"installationId":"${s.installationId}","mode":"${s.mode}","policyGeneration":${s.policyGeneration}}\n`;

const roots: string[] = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wtc-operator-session-")));
  roots.push(root);
  const state = join(root, "state");
  mkdirSync(state, { mode: 0o700 });
  chmodSync(state, 0o700);
  return { root, state, file: join(state, OPERATOR_SESSION_FILE_NAME), guard: join(state, OPERATOR_SESSION_GUARD_NAME) };
}
function plant(path: string, content: string | Buffer, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}
/** The refusal's code, after checking that it names neither a path nor the secret and wraps no filesystem error. */
function refusal(work: () => unknown): OperatorSessionFileErrorCode {
  try { work(); } catch (error) {
    expect(error).toBeInstanceOf(OperatorSessionFileError);
    const { message, cause } = error as OperatorSessionFileError;
    expect(message).not.toContain("wtc-operator-session-");
    expect(message).not.toContain(SECRET_HEX.slice(0, 16));
    expect(cause).toBeUndefined();
    return (error as OperatorSessionFileError).code;
  }
  throw new Error("expected a refusal");
}
/** A copy of a real `Stats` with some fields replaced, keeping its methods. */
const restat = (stat: fs.Stats, fields: Partial<fs.Stats>): fs.Stats => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, fields);

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("operator session file", () => {
  it("saves one canonical private file, releases the guard and reads the same frozen value", () => {
    const f = fixture(), s = session();
    saveOperatorSession(f.state, s);
    const stat = lstatSync(f.file);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o7777).toBe(0o600);
    expect(stat.nlink).toBe(1);
    expect(readFileSync(f.file, "utf8")).toBe(canonical(s));
    expect(readdirSync(f.state)).toEqual([OPERATOR_SESSION_FILE_NAME]);
    const read = readOperatorSession(f.state);
    expect(read).toEqual(s);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it("reads absence as null and needs an existing directory to save", () => {
    const f = fixture(), missing = join(f.root, "missing");
    expect(readOperatorSession(f.state)).toBeNull();
    expect(readOperatorSession(missing)).toBeNull();
    expect(() => removeOperatorSession(missing, session())).not.toThrow();
    expect(refusal(() => saveOperatorSession(missing, session()))).toBe("unavailable");
    expect(readdirSync(f.root)).toEqual(["state"]);
  });

  it("never replaces an existing entry, a dangling symlink included", () => {
    const f = fixture(), s = session();
    saveOperatorSession(f.state, s);
    expect(refusal(() => saveOperatorSession(f.state, session(OTHER)))).toBe("exists");
    expect(readFileSync(f.file, "utf8")).toBe(canonical(s));
    expect(readdirSync(f.state)).toEqual([OPERATOR_SESSION_FILE_NAME]);

    const g = fixture(), target = join(g.root, "target");
    symlinkSync(target, g.file);
    expect(refusal(() => saveOperatorSession(g.state, s))).toBe("exists");
    expect(() => lstatSync(target)).toThrow();
    expect(readdirSync(g.state)).toEqual([OPERATOR_SESSION_FILE_NAME]);
  });

  it("refuses invalid and spliced values before writing anything", () => {
    const f = fixture(), base = session();
    const accessor = { ...base } as Record<string, unknown>;
    Object.defineProperty(accessor, "secret", { get: () => base.secret, enumerable: true });
    const missing = Object.fromEntries(Object.entries(base).filter(([key]) => key !== "mode"));
    const values: unknown[] = [
      session(ID, { secret: session(OTHER).secret }),
      session(ID, { secret: base.secret.slice(0, -1) }),
      session(ID, { secret: `wcs_${ID}_${"5A".repeat(32)}` }),
      session("0f8b8a3e-1c2d-1e5f-9a6b-7c8d9e0f1a2b", { secret: `wcs_0f8b8a3e-1c2d-1e5f-9a6b-7c8d9e0f1a2b_${SECRET_HEX}` }),
      session(ID, { installationId: "c".repeat(63) }),
      session(ID, { installationId: "C".repeat(64) }),
      session(ID, { mode: "owner" }),
      session(ID, { policyGeneration: -1 }),
      session(ID, { policyGeneration: 1.5 }),
      session(ID, { policyGeneration: "3" }),
      session(ID, { policyGeneration: Number.MAX_SAFE_INTEGER + 1 }),
      { ...base, extra: 1 },
      missing,
      accessor,
      Object.assign(Object.create({ inherited: true }), base),
      null,
    ];
    for (const value of values) {
      expect(refusal(() => saveOperatorSession(f.state, value as OperatorSessionFile))).toBe("invalid");
      expect(refusal(() => removeOperatorSession(f.state, value as OperatorSessionFile))).toBe("invalid");
    }
    expect(readdirSync(f.state)).toEqual([]);
    expect(() => saveOperatorSession(f.state, session(ID, { mode: "better-auth", policyGeneration: 0 }))).not.toThrow();
  });

  it("refuses partial, noncanonical, spliced and oversize records and keeps them", () => {
    const f = fixture(), s = session(), text = canonical(s);
    const bodies: Array<string | Buffer> = [
      "",
      text.slice(0, -1),
      text.slice(0, 40),
      `${text}\n`,
      ` ${text}`,
      `\uFEFF${text}`,
      text.replace(`"mode":"token"`, `"mode":"open","mode":"token"`),
      text.replace(`"format":"worktree-control-operator-session","version":1,`, `"version":1,"format":"worktree-control-operator-session",`),
      text.replace(`"version":1`, `"version":2`),
      text.replace(`}\n`, `,"extra":1}\n`),
      text.replace(s.secret, session(OTHER).secret),
      Buffer.concat([Buffer.from(text.slice(0, 20)), Buffer.from([0xff]), Buffer.from(text.slice(21))]),
      "x".repeat(OPERATOR_SESSION_FILE_LIMIT),
      "x".repeat(OPERATOR_SESSION_FILE_LIMIT + 1),
    ];
    for (const body of bodies) {
      plant(f.file, body);
      expect(refusal(() => readOperatorSession(f.state))).toBe("malformed");
      expect(refusal(() => removeOperatorSession(f.state, s))).toBe("malformed");
      expect(readFileSync(f.file)).toEqual(Buffer.from(body));
      rmSync(f.file);
    }
  });

  it("refuses symlinks, hardlinks and non-regular entries without following, blocking or deleting them", context => {
    const f = fixture(), s = session(), elsewhere = join(f.root, "elsewhere");
    plant(elsewhere, canonical(s));
    symlinkSync(elsewhere, f.file);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    expect(readFileSync(elsewhere, "utf8")).toBe(canonical(s));
    rmSync(f.file);

    symlinkSync(join(f.root, "dangling"), f.file);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    rmSync(f.file);

    saveOperatorSession(f.state, s);
    linkSync(f.file, join(f.root, "alias"));
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    expect(lstatSync(f.file).nlink).toBe(2);
    rmSync(f.file);

    mkdirSync(f.file, { mode: 0o700 });
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    rmSync(f.file, { recursive: true });

    try { execFileSync("mkfifo", ["-m", "600", f.file], { stdio: "ignore" }); } catch {
      context.skip("mkfifo is unavailable");
      return;
    }
    // Opening a FIFO for reading would block until a writer appears; the entry is refused before any open.
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    expect(lstatSync(f.file).isFIFO()).toBe(true);
  });

  it("fails closed on the publication's transient second link and on a crash that leaves it", () => {
    const f = fixture(), s = session();
    let observed: OperatorSessionFileErrorCode | undefined;
    vi.spyOn(fs, "linkSync").mockImplementation((existing, created) => {
      real.linkSync(existing, created);
      if (created === f.file) observed = refusal(() => readOperatorSession(f.state));
    });
    saveOperatorSession(f.state, s);
    expect(observed).toBe("unsafe");
    expect(readOperatorSession(f.state)).toEqual(s);

    // A command that stopped between its link and its unlink: the alias stays until the operator deletes it.
    vi.restoreAllMocks();
    const alias = join(f.state, `.operator-session-${OTHER}.tmp`);
    linkSync(f.file, alias);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    expect(readdirSync(f.state).sort()).toEqual([alias.slice(f.state.length + 1), OPERATOR_SESSION_FILE_NAME].sort());
  });

  it("refuses unsafe file permissions and ownership without repairing them", () => {
    const f = fixture(), s = session();
    saveOperatorSession(f.state, s);
    for (const mode of [0o644, 0o640, 0o604, 0o400, 0o700, 0o4600]) {
      chmodSync(f.file, mode);
      if ((lstatSync(f.file).mode & 0o7777) !== mode) continue;
      expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
      expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
      expect(lstatSync(f.file).mode & 0o7777).toBe(mode);
    }
    chmodSync(f.file, 0o600);
    expect(readOperatorSession(f.state)).toEqual(s);

    vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = real.lstatSync(path, options) as fs.Stats;
      return path === f.file ? restat(stat, { uid: stat.uid + 1 }) : stat;
    }) as unknown as typeof fs.lstatSync);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    vi.restoreAllMocks();
    expect(readOperatorSession(f.state)).toEqual(s);
  });

  it("refuses an unsafe state directory, a symlink at its final component and a writable ancestor", () => {
    const f = fixture(), s = session();
    chmodSync(f.state, 0o750);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => saveOperatorSession(f.state, s))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    chmodSync(f.state, 0o700);

    const alias = join(f.root, "alias");
    symlinkSync(f.state, alias);
    expect(refusal(() => saveOperatorSession(alias, s))).toBe("unsafe");
    expect(refusal(() => readOperatorSession(alias))).toBe("unsafe");
    expect(readdirSync(f.state)).toEqual([]);
    // An alias among the ancestors resolves as the controller resolves the state directory.
    saveOperatorSession(f.state, s);
    const linkedParent = join(f.root, "linked-root");
    symlinkSync(f.root, linkedParent);
    expect(readOperatorSession(join(linkedParent, "state"))).toEqual(s);

    const plain = join(f.root, "plain");
    plant(plain, "not a directory");
    expect(refusal(() => readOperatorSession(plain))).toBe("unsafe");

    chmodSync(f.root, 0o777);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    chmodSync(f.root, 0o700);

    const otherUser = process.getuid!() + 1;
    vi.spyOn(process, "getuid").mockReturnValue(otherUser);
    expect(refusal(() => readOperatorSession(f.state))).toBe("unsafe");
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("unsafe");
    vi.restoreAllMocks();
    expect(readOperatorSession(f.state)).toEqual(s);
  });

  it("removes only the expected session and keeps a replacement", () => {
    const f = fixture(), s = session(), replacement = session(OTHER);
    removeOperatorSession(f.state, s);
    saveOperatorSession(f.state, replacement);
    removeOperatorSession(f.state, s);
    expect(readOperatorSession(f.state)).toEqual(replacement);
    removeOperatorSession(f.state, replacement);
    expect(readOperatorSession(f.state)).toBeNull();
    removeOperatorSession(f.state, replacement);
    // The same session ID under other binding facts is another record.
    saveOperatorSession(f.state, s);
    removeOperatorSession(f.state, session(ID, { policyGeneration: 4 }));
    expect(readOperatorSession(f.state)).toEqual(s);
    removeOperatorSession(f.state, s);
    expect(readdirSync(f.state)).toEqual([]);
  });

  it("serializes mutations with a guard that is refused on contention and never taken over", () => {
    const f = fixture(), s = session();
    mkdirSync(f.guard, { mode: 0o700 });
    expect(refusal(() => saveOperatorSession(f.state, s))).toBe("busy");
    expect(readdirSync(f.state)).toEqual([OPERATOR_SESSION_GUARD_NAME]);
    rmSync(f.guard, { recursive: true });

    saveOperatorSession(f.state, s);
    mkdirSync(f.guard, { mode: 0o700 });
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("busy");
    expect(readOperatorSession(f.state)).toEqual(s);
    rmSync(f.guard, { recursive: true });

    // A command already inside save holds the guard: a concurrent close and open are refused, not interleaved.
    rmSync(f.file);
    const inner: OperatorSessionFileErrorCode[] = [];
    vi.spyOn(fs, "linkSync").mockImplementation((existing, created) => {
      inner.push(refusal(() => removeOperatorSession(f.state, s)), refusal(() => saveOperatorSession(f.state, session(OTHER))));
      real.linkSync(existing, created);
    });
    saveOperatorSession(f.state, s);
    expect(inner).toEqual(["busy", "busy"]);
    expect(readdirSync(f.state)).toEqual([OPERATOR_SESSION_FILE_NAME]);
  });

  it("a remove that finds the name changed before its unlink keeps the file", () => {
    const f = fixture(), s = session();
    saveOperatorSession(f.state, s);
    let calls = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = real.lstatSync(path, options) as fs.Stats;
      // The third lstat of the name is remove's last check before its unlink.
      return path === f.file && ++calls === 3 ? restat(stat, { ctimeMs: stat.ctimeMs + 1 }) : stat;
    }) as unknown as typeof fs.lstatSync);
    expect(refusal(() => removeOperatorSession(f.state, s))).toBe("changed");
    expect(calls).toBe(3);
    vi.restoreAllMocks();
    expect(readOperatorSession(f.state)).toEqual(s);
    expect(() => lstatSync(f.guard)).toThrow();
  });

  it("reads a concurrent removal as absent and any other concurrent change as a refusal", () => {
    const f = fixture(), s = session();
    saveOperatorSession(f.state, s);
    let removed = false;
    vi.spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (path === f.file && !removed) { removed = true; real.unlinkSync(f.file); }
      return real.openSync(path, flags, mode);
    }) as unknown as typeof fs.openSync);
    expect(readOperatorSession(f.state)).toBeNull();
    vi.restoreAllMocks();

    saveOperatorSession(f.state, s);
    let replaced = false;
    vi.spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (path === f.file && !replaced) {
        replaced = true;
        real.unlinkSync(f.file);
        saveOperatorSession(f.state, session(OTHER));
      }
      return real.openSync(path, flags, mode);
    }) as unknown as typeof fs.openSync);
    expect(refusal(() => readOperatorSession(f.state))).toBe("changed");
    vi.restoreAllMocks();
    expect(readOperatorSession(f.state)).toEqual(session(OTHER));

    const reads = vi.spyOn(fs, "readSync").mockImplementation(() => 0);
    expect(refusal(() => readOperatorSession(f.state))).toBe("changed");
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("removes its unpublished file and the guard when writing fails", () => {
    const f = fixture();
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw Object.assign(new Error(`EIO: i/o error, fsync '${f.state}'`), { code: "EIO" });
    });
    expect(refusal(() => saveOperatorSession(f.state, session()))).toBe("unavailable");
    expect(readdirSync(f.state)).toEqual([]);
    saveOperatorSession(f.state, session());
    expect(readOperatorSession(f.state)).toEqual(session());
  });
});
