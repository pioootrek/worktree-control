import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { acquireControllerLock } from "./controller-lock";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("acquireControllerLock", () => {
  it("rejects another live controller and releases only its own lock", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-lock-"));
    directories.push(directory);
    const path = join(directory, "state", "controller.lock");
    const lock = acquireControllerLock(path);

    expect(() => acquireControllerLock(path)).toThrow(`PID ${process.pid}`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid });

    lock.release();
    expect(() => acquireControllerLock(path).release()).not.toThrow();
  });

  it("preserves an incomplete lock until it can be inspected", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-lock-"));
    directories.push(directory);
    const path = join(directory, "controller.lock");
    writeFileSync(path, "not-json");

    expect(() => acquireControllerLock(path)).toThrow("incomplete");
    expect(readFileSync(path,"utf8")).toBe("not-json");
  });

  it("replaces a complete lock only after its owner is gone", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-lock-"));
    directories.push(directory);
    const path = join(directory,"controller.lock");
    writeFileSync(path, JSON.stringify({pid:2147483647,token:"stale",startedAt:"now"}));
    const lock = acquireControllerLock(path);
    expect(JSON.parse(readFileSync(path,"utf8")).pid).toBe(process.pid);
    lock.release();
  });

  it("takes over a lock without content only when it is older than this boot", () => {
    const { directory, path } = place();
    for (const content of ["", "\0\0\0\0"]) {
      writeFileSync(path, content);
      expect(() => acquireControllerLock(path), JSON.stringify(content)).toThrow("incomplete");
      expect(readFileSync(path, "utf8")).toBe(content);
      utimesSync(path, new Date(0), new Date(0));
      acquireControllerLock(path).release();
      expect(readdirSync(directory)).toEqual([]);
    }
    // Content nobody recognizes stays for a person to look at, however old it is.
    writeFileSync(path, "not-json");
    utimesSync(path, new Date(0), new Date(0));
    expect(() => acquireControllerLock(path)).toThrow("incomplete");
  });

  it("names the guard that a crash left behind and never takes it over", () => {
    const { directory, path } = place();
    mkdirSync(`${path}.acquiring`);
    expect(() => acquireControllerLock(path)).toThrow(`remove the empty directory ${path}.acquiring.`);
    expect(readdirSync(directory)).toEqual(["controller.lock.acquiring"]);
  });

  it("leaves nothing of its own behind when it is refused", () => {
    const { directory, path } = place();
    const lock = acquireControllerLock(path), held = readFileSync(path, "utf8");
    expect(() => acquireControllerLock(path)).toThrow("already running");
    expect(readdirSync(directory)).toEqual(["controller.lock"]);
    expect(readFileSync(path, "utf8")).toBe(held);
    lock.release();
  });

  describe.runIf(process.platform === "linux")("a PID that was handed out again", () => {
    /** What this process records, so that each case changes one thing. */
    function recorded(path: string) {
      const lock = acquireControllerLock(path), record = JSON.parse(readFileSync(path, "utf8"));
      lock.release();
      expect(record.process).toEqual({ bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), pidNamespace: expect.stringMatching(/^pid:/), startTicks: expect.any(Number) });
      return { ...record, token: "another" };
    }

    it("does not stand for the owner after a reboot or for a process that started at another time", () => {
      const { path } = place(), record = recorded(path);
      const { bootId, startTicks } = record.process;
      // This process itself holds the PID, as after a reboot of a small machine; its parent stands for an unrelated one.
      for (const pid of [process.pid, process.ppid]) {
        for (const change of [{ bootId: bootId.replace(/^./, bootId[0] === "0" ? "1" : "0") }, { startTicks: startTicks + 1_000_000 }]) {
          writeFileSync(path, JSON.stringify({ ...record, pid, process: { ...record.process, ...change } }));
          const lock = acquireControllerLock(path);
          expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
          lock.release();
        }
      }
    });

    it("does not keep the lock of an earlier release from before this boot when this process got its PID", () => {
      const { path } = place(), earlierRelease = { pid: process.pid, token: "another", startedAt: new Date(0).toISOString() };
      writeFileSync(path, JSON.stringify(earlierRelease));
      acquireControllerLock(path).release();
      // Another process with the PID can be the owner itself, whose clock was wrong when it started.
      writeFileSync(path, JSON.stringify({ ...earlierRelease, pid: process.ppid }));
      expect(() => acquireControllerLock(path)).toThrow(`PID ${process.ppid}`);
    });

    it("is believed where nothing proves the opposite", () => {
      const { path } = place(), record = recorded(path);
      const { process: identity, ...earlierRelease } = record;
      const cases = {
        "the owner itself": record,
        "a record of an earlier release": earlierRelease,
        "a process of another container on this host": { ...record, process: { ...identity, pidNamespace: "pid:[1]", startTicks: 1 } },
        "an unreadable identity": { ...record, process: { bootId: 1 } },
      };
      for (const [name, value] of Object.entries(cases)) {
        writeFileSync(path, JSON.stringify(value));
        expect(() => acquireControllerLock(path), name).toThrow(`PID ${process.pid}`);
        expect(JSON.parse(readFileSync(path, "utf8")), name).toEqual(value);
      }
    });
  });
});

function place() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-lock-"));
  directories.push(directory);
  return { directory, path: join(directory, "controller.lock") };
}
