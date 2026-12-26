import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { backupIdSchema } from "@/shared/contracts/backups";

/**
 * A create or a restore that has been sent and whose outcome is not known yet, kept in this tab so that a reload can
 * still ask for it. It holds the key of the request and never a credential: only the same owner, signed in again, can
 * ask with it.
 */
export interface SavedRequest {
  key: string;
  /** When its key was used first. */
  sentAt: number;
  /**
   * Since when nobody knows its outcome; null while it is on its way. The controller may still work on it for `patience`
   * (ms) from then on before it records it. The click does not count: the request may leave the browser long after it.
   */
  openedAt: number | null;
  patience: number;
  /** The copy a restore installs, and when it was taken. */
  copy: { id: string; createdAt: string | null } | null;
}

/** A request whose outcome nobody knows yet. */
export interface OpenRequest {
  /**
   * `asking`: the controller is asked what became of it; `missing`: it has no record yet and may still be at work on it;
   * `absent`: it has none, and its time for that is over; `silent`: it does not answer; `unclear`: it does not say.
   */
  answer: "asking" | "missing" | "absent" | "silent" | "unclear";
  /** Why the controller does not say. */
  trouble: string | null;
  /** Why it refused to have the request repeated, which says nothing of the attempt before. */
  refusal: string | null;
  /** Its key answers for good that nobody knows. */
  spent: boolean;
}
export type RequestKind = "create" | "restore";

const NAMES = { create: "backup-create", restore: "backup-restore" } as const satisfies Record<RequestKind, string>;
/** The one entry of released versions, which named the credential it belonged to by its first characters. */
const FORMER_NAME = "backup-operation";

// The local dashboard also runs over HTTP, where randomUUID is unavailable.
export const requestKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");

/** A copy is requested at once. Before a restore is recorded, the whole copy is checked, for as long as the operator allows. */
const CREATE_PATIENCE_MS = 30_000;
const RESTORE_MARGIN_MS = 120_000;
/** The longest check an operator can allow. */
const LONGEST_CHECK_SECONDS = 3_600;
const patienceFor = (copy: SavedRequest["copy"], checkSeconds: number): number => (copy === null ? CREATE_PATIENCE_MS : checkSeconds * 1_000 + RESTORE_MARGIN_MS);

/** A new decision, under a key of its own. `checkSeconds`: how long the check of a copy may take. */
export function newRequest(copy: SavedRequest["copy"], checkSeconds = LONGEST_CHECK_SECONDS): SavedRequest {
  return { key: requestKey(), sentAt: Date.now(), openedAt: null, patience: patienceFor(copy, checkSeconds), copy };
}

/** Whether the controller may still be at work on a request it has no record of: that it has none proves nothing until then. */
export const maybeUnderWay = ({ openedAt, patience }: Pick<SavedRequest, "openedAt" | "patience">, now: number): boolean => openedAt === null || now - openedAt < patience;

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** Storage may be blocked or full: then only a reload loses the request. */
const attempt = <T>(work: () => T, otherwise: T): T => { try { return work(); } catch { return otherwise; } };

/** The unsettled request of `owner`; anything else in its place is ignored. */
export function readRequest(storage: TabStorage, kind: RequestKind, owner: string): SavedRequest | null {
  return attempt(() => {
    removeStoredValue(storage, FORMER_NAME);
    const raw = readStoredValue(storage, NAMES[kind]);
    const value = raw === null ? null : JSON.parse(raw) as Record<string, unknown> | null;
    if (value === null || typeof value !== "object" || value.owner !== owner) return null;
    const { key, sentAt, openedAt, patience, copyId, copyAt } = value;
    if (typeof key !== "string" || !/^[a-f0-9]{48}$/.test(key) || typeof sentAt !== "number" || !Number.isFinite(sentAt)) return null;
    const timing = (copy: SavedRequest["copy"]) => ({
      sentAt, openedAt: typeof openedAt === "number" && Number.isFinite(openedAt) ? openedAt : null,
      patience: typeof patience === "number" && Number.isFinite(patience) ? patience : patienceFor(copy, LONGEST_CHECK_SECONDS),
    });
    if (kind === "create") return { key, ...timing(null), copy: null };
    const id = backupIdSchema.safeParse(copyId);
    const createdAt = typeof copyAt === "string" && Number.isFinite(Date.parse(copyAt)) ? copyAt : null;
    if (!id.success) return null;
    const copy = { id: id.data, createdAt };
    return { key, ...timing(copy), copy };
  }, null);
}

export function saveRequest(storage: TabStorage, kind: RequestKind, owner: string, { copy, ...request }: SavedRequest): void {
  attempt(() => writeStoredValue(storage, NAMES[kind], JSON.stringify({ owner, ...request, ...(copy ? { copyId: copy.id, copyAt: copy.createdAt } : {}) })), undefined);
}

export function forgetRequest(storage: TabStorage, kind: RequestKind): void {
  attempt(() => removeStoredValue(storage, NAMES[kind]), undefined);
}
