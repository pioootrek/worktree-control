import type { ControllerLock } from "../controller-lock";
import { diagnosticCodes } from "../diagnostic-code";

interface Closer { close(): void | Promise<void> }

/**
 * What a failed handoff may say. A failure of a file names a host path, so
 * only a code leaves: a fixed one, or the name of the system error. The replaced installation being closed until its
 * operator resumes it is how a completed restore ends, not a failure.
 */
function restoreReport(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "security_fence_recovery_required") return "The controller stopped after the restore (security_fence_recovery_required). On this host, run auth fence inspect, then auth fence resume.";
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? `Restore handoff failed (${code}).` : "Restore handoff failed.";
}

const SHUTDOWN_FAILED = "Controller shutdown did not complete cleanly.";
/**
 * The one line a failed shutdown after a signal prints: the fixed message, the known codes of the nested failures and
 * what the process does next. A failure can name a host path, SQL or a credential, so its text is never repeated; a
 * failure without a known code is only said to have none.
 */
export function shutdownFailureReport(error: unknown): string {
  const codes = diagnosticCodes(error);
  return `${SHUTDOWN_FAILED} ${codes.length > 0 ? `Known cause codes: ${codes.join(", ")}.` : "No known cause code."} `
    + "The process keeps running and keeps the ownership it has not released.";
}

/** Restore failures must join the original handoff before releasing its owner. */
export function createControllerRestoreFailure(deps: {
  shutdown(handoff: boolean): Promise<void>;
  controllerLock: ControllerLock;
  report(message: string): void;
  exit(code: number): void;
  /** Keep a referenced process lifetime and failed exit state after unconfirmed cleanup. */
  retainOwnership(): void;
}) {
  return async (error: unknown): Promise<void> => {
    deps.report(restoreReport(error));
    try {
      await deps.shutdown(true);
      deps.controllerLock.release();
      deps.exit(1);
    } catch {
      // No forced exit or lock release while resources may still be owned.
      deps.retainOwnership();
      deps.report("Restore cleanup is unconfirmed; ownership retained. Operator recovery is required.");
    }
  };
}

/** Owning CLI shutdown sequence. Kept separate so isolated fixtures can exercise its ordering. */
export function createControllerShutdown(deps: {
  service: { closeAdmission(): void; shutdown(): Promise<void> };
  stopping(): void;
  userSchedules: Closer | undefined;
  backups: Closer;
  remoteVerification: Closer | null;
  mcp: Closer | null;
  controller: Closer;
  adminSocket: Closer;
  /** Drained after external producers/listeners, before service closes SQLite. */
  authenticationProvider?: { dispose(): Promise<void> };
  removeServiceAccess(): void;
  controllerLock: ControllerLock;
}) {
  let completion: Promise<void> | undefined;
  let selectedHandoff = false;
  return (handoff = false): Promise<void> => {
    if (completion) {
      // A normal stop cannot later promise to retain ownership for a restore.
      if (handoff !== selectedHandoff) return Promise.reject(new Error("Controller shutdown mode cannot change after shutdown starts."));
      return completion;
    }
    selectedHandoff = handoff;
    let resolve!: () => void, reject!: (error: unknown) => void;
    completion = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    // Publish the promise before invoking any dependency, including synchronous closers.
    void (async () => {
      try {
        // Fence synchronously; listeners then drain already accepted responses.
        deps.service.closeAdmission();
        deps.stopping();
        const failures: unknown[] = [];
        for (const closer of [deps.userSchedules, deps.backups]) {
          try { await closer?.close(); } catch (error) { failures.push(error); }
        }
        const listeners = await Promise.allSettled(
          [deps.remoteVerification, deps.mcp, deps.controller, deps.adminSocket]
            .map(closer => Promise.resolve().then(() => closer?.close())),
        );
        failures.push(...listeners.filter(result => result.status === "rejected").map(result => result.reason));
        // Never close SQLite while a producer/listener might still use it.
        if (failures.length) throw new AggregateError(failures);
        await deps.authenticationProvider?.dispose();
        await deps.service.shutdown();
        deps.removeServiceAccess();
        if (!handoff) deps.controllerLock.release();
      } catch (error) {
        // Retain failure as well as ownership: later calls cannot report a false success.
        throw new AggregateError([error], SHUTDOWN_FAILED);
      }
    })().then(resolve, reject);
    return completion;
  };
}
