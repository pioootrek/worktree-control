import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { acquireControllerLock, ControllerAlreadyRunningError, type ControllerLock } from "../server/controller-lock";
import type { AppPaths } from "../server/paths";
import { outOfSpace } from "./storage-space";

/** How long a command waits for another one that has the lock at this moment. */
export const COMMAND_LOCK_WAIT_MS = 5_000;
const RETRY_MS = 25;

/**
 * The controller lock for one command. It is acquired, or refused, by `acquireControllerLock` alone; this only decides
 * what a refusal means for a command:
 *
 * - A controller answers on its private socket: `ControllerAlreadyRunningError`, so the command asks that controller.
 *   This holds also when the lock could not be tried, because its record found no space on the disk or another command
 *   was trying it at the same moment.
 * - Another command has the lock, or tries it: the command waits up to `waitMs` for it.
 * - Anything else, such as a full disk without a controller or an unreadable lock: the failure itself.
 */
export async function acquireCommandLock(paths: Pick<AppPaths, "controllerLockPath" | "adminSocketPath">, waitMs = COMMAND_LOCK_WAIT_MS): Promise<ControllerLock> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let failure: unknown;
    try { return acquireControllerLock(paths.controllerLockPath); } catch (error) { failure = error; }
    const held = failure instanceof ControllerAlreadyRunningError, tried = beingTried(failure);
    // A lock of this very process does not become free by waiting for it.
    if (failure instanceof ControllerAlreadyRunningError && failure.pid === process.pid) throw failure;
    if (!held && !tried && !outOfSpace(failure)) throw failure;
    if (await controllerListens(paths.adminSocketPath)) throw held ? failure : new ControllerAlreadyRunningError(recordedPid(paths.controllerLockPath));
    if ((!held && !tried) || Date.now() >= deadline) throw failure;
    await delay(RETRY_MS);
  }
}

/** The lock's guard is held for a moment by whoever tries the lock. It has no code of its own, only this message. */
function beingTried(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Ownership acquisition is in progress");
}

/** Whether a process listens on the controller's socket, in a directory only this user can write. Nothing is sent. */
function controllerListens(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    // A socket that exists but cannot take another connection now is a busy controller's.
    socket.once("error", (error: NodeJS.ErrnoException) => { resolve(error.code === "EAGAIN"); });
  });
}

/** For the text of the refusal only; 0 when the record cannot be read. */
function recordedPid(path: string): number {
  try {
    const { pid } = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    return typeof pid === "number" ? pid : 0;
  } catch { return 0; }
}
