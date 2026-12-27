import { readStoredValue, writeStoredValue } from "@/lib/browser-storage";
import type { FailureKind } from "@/features/projects/project-management-model";
import { parseRemoteInput } from "@/shared/contracts/remote-operations";
import type { RegisterInput, SetupReason, WorkerDraft } from "./worker-model";

/** A registration that has left the page, until its outcome is known. */
export interface SentRegistration {
  key: string;
  input: RegisterInput;
  /** What the other machine will have to do once it is accepted. */
  reason: SetupReason | null;
}

/** Why a registration was refused, without the words. */
export interface Refusal { kind: Exclude<FailureKind, "session">; reason: string | null }

/** What stands in place of the list, for one project. */
export type Step =
  /** `editing`: the worker the form changes, null for a new one. `sent` is kept while its outcome is not known, `refusal` until the user has seen it. */
  | { kind: "form"; editing: string | null; draft: WorkerDraft; sent: SentRegistration | null; refusal: Refusal | null }
  | { kind: "setup"; workerId: string; reason: SetupReason | null };

export type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const NAME = "worker-steps";
/** Drafts of more projects than anyone fills in at once. */
const MAX_PROJECTS = 8;

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);
const REASONS: readonly SetupReason[] = ["new", "first", "joined", "taken", "presets", "executor", "renewed"];
const reasonOf = (value: unknown): SetupReason | null => REASONS.find(reason => reason === value) ?? null;
const KINDS: readonly Refusal["kind"][] = ["committed", "unknown", "conflict", "access", "freshLogin", "invalid", "retryable", "failed"];
function refusalOf(value: unknown): Refusal | null {
  const refusal = record(value);
  const kind = KINDS.find(known => known === refusal?.kind);
  return kind === undefined ? null : { kind, reason: typeof refusal!.reason === "string" ? refusal!.reason : null };
}

function stepOf(value: unknown): Step | null {
  const step = record(value);
  if (step?.kind === "setup") return typeof step.workerId === "string" ? { kind: "setup", workerId: step.workerId, reason: reasonOf(step.reason) } : null;
  const draft = record(step?.draft);
  if (step?.kind !== "form" || draft === null) return null;
  const { name, workerId, ownId, suffix, presetIds, accountId } = draft;
  if (typeof name !== "string" || typeof workerId !== "string" || typeof suffix !== "string" || !/^(?:[a-z0-9]{4})?$/.test(suffix) || !Array.isArray(presetIds) || !presetIds.every(id => typeof id === "string")) return null;
  const sent = record(step.sent);
  let kept: SentRegistration | null = null;
  if (sent !== null && typeof sent.key === "string" && /^[a-f0-9]{48}$/.test(sent.key)) {
    try { kept = { key: sent.key, input: parseRemoteInput("worker.register", sent.input), reason: reasonOf(sent.reason) }; } catch { return null; }
  }
  return {
    kind: "form", editing: typeof step.editing === "string" ? step.editing : null, sent: kept, refusal: refusalOf(step.refusal),
    draft: { name, workerId, ownId: ownId === true, suffix, presetIds, accountId: typeof accountId === "string" ? accountId : null },
  };
}

/** Storage may be blocked, which reading `window.sessionStorage` itself can say, or full: then only leaving the view loses the step. */
const attempt = <T>(work: () => T, otherwise: T): T => { try { return work(); } catch { return otherwise; } };

function readAll(storage: TabStorage, owner: string): Record<string, unknown> {
  const raw = readStoredValue(storage, NAME);
  const saved = raw === null ? null : record(JSON.parse(raw));
  return saved?.owner === owner ? record(saved.steps) ?? {} : {};
}

/**
 * Where `owner` is with a worker of the project, kept in this tab so that another view, a reload or a new sign-in does
 * not lose it. It never holds a credential: the page has none to put there.
 */
export function readStep(storage: () => TabStorage, owner: string, projectId: string): Step | null {
  return attempt(() => {
    const steps = readAll(storage(), owner);
    return Object.hasOwn(steps, projectId) ? stepOf(steps[projectId]) : null;
  }, null);
}

export function saveStep(storage: () => TabStorage, owner: string, projectId: string, step: Step | null): void {
  attempt(() => {
    const tab = storage();
    const others = Object.entries(readAll(tab, owner)).filter(([id]) => id !== projectId);
    const steps = step === null ? others : [...others.slice(1 - MAX_PROJECTS), [projectId, step] as const];
    writeStoredValue(tab, NAME, JSON.stringify({ owner, steps: Object.fromEntries(steps) }));
  }, undefined);
}
