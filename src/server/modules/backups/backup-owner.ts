import { storedPrincipalKey } from "@/server/infrastructure/sqlite";
import type { ScheduleOwner } from "./user-export-artifact";

/** The durable principal of accepted backup work: never a credential or a session. */
export type BackupOwner = ScheduleOwner;

/** The name a record keeps for its principal. */
export const ownerKey: (owner: BackupOwner) => string = storedPrincipalKey;

/**
 * Whether a recorded name is this principal. Full authority is one principal
 * under several names: `installation` or `operator` by mode, and before
 * D3-11 `local-admin` (the private socket), `installation:<token>` (HTTP) or
 * `local-uid:<uid>` (the offline CLI).
 */
export function ownsRecord(owner: BackupOwner, recorded: string): boolean {
  return owner.kind === "account" ? recorded === ownerKey(owner) : /^(installation|operator|local-admin|installation:.+|local-uid:.+)$/.test(recorded);
}
