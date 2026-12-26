import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { backupIdSchema } from "@/shared/contracts/backups";

/**
 * A create or a restore that has been sent and whose outcome is not known yet, kept in this tab so that a reload can
 * still ask for it. It holds the key of the request and never a credential: only the same owner, signed in again, can
 * ask with it.
 */
export interface SavedRequest {
  key: string;
  sentAt: number;
  /** The copy a restore installs, and when it was taken. */
  copy: { id: string; createdAt: string | null } | null;
}
export type RequestKind = "create" | "restore";

const NAMES = { create: "backup-create", restore: "backup-restore" } as const satisfies Record<RequestKind, string>;
/** The one entry of released versions, which named the credential it belonged to by its first characters. */
const FORMER_NAME = "backup-operation";

// The local dashboard also runs over HTTP, where randomUUID is unavailable.
export const requestKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");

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
    const { key, sentAt, copyId, copyAt } = value;
    if (typeof key !== "string" || !/^[a-f0-9]{48}$/.test(key) || typeof sentAt !== "number" || !Number.isFinite(sentAt)) return null;
    if (kind === "create") return { key, sentAt, copy: null };
    const id = backupIdSchema.safeParse(copyId);
    const createdAt = typeof copyAt === "string" && Number.isFinite(Date.parse(copyAt)) ? copyAt : null;
    return id.success ? { key, sentAt, copy: { id: id.data, createdAt } } : null;
  }, null);
}

export function saveRequest(storage: TabStorage, kind: RequestKind, owner: string, { key, sentAt, copy }: SavedRequest): void {
  attempt(() => writeStoredValue(storage, NAMES[kind], JSON.stringify({ owner, key, sentAt, ...(copy ? { copyId: copy.id, copyAt: copy.createdAt } : {}) })), undefined);
}

export function forgetRequest(storage: TabStorage, kind: RequestKind): void {
  attempt(() => removeStoredValue(storage, NAMES[kind]), undefined);
}
