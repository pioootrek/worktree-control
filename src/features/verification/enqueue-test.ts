import type { TranslationKey } from "@/i18n/messages";
import { rememberTestChoice } from "./test-choice";
import { testRunFailureMessage, type TestRunSession } from "./test-run-session";

/**
 * What a dashboard hands its enqueue controls (D3-7): the session that sends `test_run.enqueue` (bound to the tab's
 * coordination session, which becomes the run's originating session) and the exact own claim to present. A claim is
 * never acquired for a test: `reservation` resolves the ID of this session's own claim when it pins the same
 * worktree, and null otherwise; the controller still decides, and refuses a worktree another session reserved.
 */
export interface EnqueueControls {
  session: TestRunSession | null;
  reservation: (registrationId: string, worktreePath: string) => Promise<string | null>;
  /** Runs changed: the dashboard reads them again. */
  onQueued?: () => void;
}

export interface TestTarget {
  registrationId: string;
  worktreePath: string;
  presetId: string;
  mappingVersion: number | null;
}

/** Queues one run, remembers it as the last choice of its registration and answers null, or the fixed text of why it was not queued. */
export async function enqueueTest({ session, reservation, onQueued }: EnqueueControls, target: TestTarget, t: (key: TranslationKey) => string): Promise<string | null> {
  const { registrationId, worktreePath, presetId, mappingVersion } = target;
  if (!session) return t("projectManage.failure.failed");
  // The exact own claim, read now: a claim that cannot be read is never guessed, and nothing is sent.
  let reservationId: string | null;
  try { reservationId = await reservation(registrationId, worktreePath); } catch { return t("tests.reservationUnknown"); }
  try {
    await session.write("test_run.enqueue", {
      registrationId, worktreePath, presetId,
      ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }),
      ...(reservationId === null ? {} : { reservationId }),
    }, t("tests.queuedNotice"));
  } catch (cause) { return testRunFailureMessage(cause, t("projectManage.failure.failed")); }
  rememberTestChoice(session.owner, registrationId, { worktreePath, presetId });
  onQueued?.();
  return null;
}
