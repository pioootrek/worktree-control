import type { DatabaseAdmission } from "../database-admission";
import type { AuthenticationMode } from "../modules/authentication";

/** What startup activation needs from the controller's sole store: its admission and the coordination session port. */
export interface CoordinationActivationStore {
  readonly admission: DatabaseAdmission;
  coordinationSessions(): { activate(mode: AuthenticationMode, now: number): void };
}

/**
 * D1c-1 startup activation, once per database-owner lifetime (every start and
 * every handoff reopen): inside one core admission on the sole store, durably
 * deletes every coordination session the controller's **activated** mode
 * cannot use (another mode, installation or policy generation), and every
 * session expired and close receipt elapsed at the time `now` answers once
 * inside that admission. An unsupported mode is refused. The caller passes
 * `AuthenticationService.mode()`, the boot mode, never a pending selection: a
 * stored mode choice changes nothing until the next start activates it.
 * Deleted rows never return, so a change A→B→A, or a clock set back after the
 * start, revives nothing.
 *
 * Runs before services, schedules, jobs or listeners may start work. A refusal
 * (the clock's included) rejects with its error, unchanged and without a
 * retry; the caller fails startup and releases what it owns, so admission
 * stays closed.
 */
export async function activateCoordinationSessions(
  store: CoordinationActivationStore, mode: AuthenticationMode, now: () => number = Date.now,
): Promise<void> {
  await store.admission.run(() => store.coordinationSessions().activate(mode, now()));
}
