import { z } from "zod";
import type { ProjectId, ProjectStatusResult, RegistrationSummary } from "./operations";

/**
 * Input contract of `project.wait` on the operations surface (D3-3c;
 * dispositions row 1.5). Browser-safe: it imports only types from
 * `operations.ts`, and no builtin, server or CLI path. Its production
 * importers are exactly the operation, the API and unix listener, the MCP
 * catalogue and the CLI command; no browser code reads it
 * (`src/server/modules/operations/unmounted.test.ts`). The result projection
 * belongs to the operation.
 *
 * - `projectId` is exact and untrimmed, in the grammar of `operations.ts`.
 * - `cursor` is opaque and untrimmed: 1 to 128 UTF-16 code units, well
 *   formed, without C0, DEL or C1 control characters. Any such text is
 *   accepted, a stale or never-issued one (such as `unobserved`) included:
 *   the operation answers it as a change, which seeds the caller's cursor.
 * - `timeoutMs` is an optional integer from 1 to 20000. The schema carries no
 *   default, trim or transform, so its generated MCP input schema equals its
 *   output schema; `parseProjectWait` applies the 10 second default.
 * - No `idempotencyKey`: a wait changes nothing.
 *
 * `parseProjectWait` reads each own property of a plain object once, through
 * its descriptor, so a getter or proxy cannot answer differently later; only
 * string and number values pass. Every refusal is the same plain `Error`.
 */

/** The contract's project ID grammar (`operations.ts`), exact and untrimmed. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const ID_MAX_LENGTH = 160;
/**
 * Well-formed text without C0, DEL or C1 controls. It means the same with and
 * without the `u` flag, so the generated JSON schema pattern agrees with it.
 */
const CURSOR_PATTERN = /^(?:[^\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$/;

export const PROJECT_WAIT_DEFAULT_MS = 10_000;
export const PROJECT_WAIT_MAX_MS = 20_000;
/** Cursor length in UTF-16 code units. */
export const PROJECT_WAIT_CURSOR_MAX = 128;
/** The message of every refusal. */
export const PROJECT_WAIT_INVALID_INPUT = "invalid_project_wait";

export const projectWaitSchema = z.strictObject({
  projectId: z.string().regex(ID_PATTERN),
  cursor: z.string().min(1).max(PROJECT_WAIT_CURSOR_MAX).regex(CURSOR_PATTERN),
  timeoutMs: z.number().int().min(1).max(PROJECT_WAIT_MAX_MS).optional(),
});

/** The normalized input: every field present, the default applied. */
export interface ProjectWaitInput {
  projectId: ProjectId;
  cursor: string;
  timeoutMs: number;
}

/**
 * Result of `project.wait`: at most one event. `changed` carries the compact
 * status the new cursor describes, including claim relation and path only.
 * A timeout carries no status. `retryAfterMs`
 * paces the next wait either way.
 */
export type ProjectWaitResult = { projectId: ProjectId; epoch: string; cursor: string; retryAfterMs: number } & (
  | { changed: true; status: ProjectStatusResult & { compact: true; registrations: RegistrationSummary[] } }
  | { changed: false; status?: never }
);

const FIELDS: ReadonlySet<string> = new Set(["projectId", "cursor", "timeoutMs"]);

const refusal = () => new Error(PROJECT_WAIT_INVALID_INPUT);

/**
 * Validates one `project.wait` input and returns fresh plain data with all
 * three fields. Throws a plain `Error` with `PROJECT_WAIT_INVALID_INPUT` for
 * any refusal; nothing about the input reaches the message.
 */
export function parseProjectWait(raw: unknown): ProjectWaitInput {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw refusal();
    const prototype: unknown = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) throw refusal();
    const keys = Reflect.ownKeys(raw);
    if (keys.length > FIELDS.size) throw refusal();
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (typeof key !== "string" || !FIELDS.has(key)) throw refusal();
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
      const value: unknown = descriptor.value;
      // Bound the text before any pattern runs; the ID is the longer field.
      if (!(typeof value === "string" && value.length <= ID_MAX_LENGTH) && typeof value !== "number") throw refusal();
      copy[key] = value;
    }
    const parsed = projectWaitSchema.safeParse(copy);
    if (!parsed.success) throw refusal();
    const { projectId, cursor, timeoutMs } = parsed.data;
    return { projectId: projectId as ProjectId, cursor, timeoutMs: timeoutMs ?? PROJECT_WAIT_DEFAULT_MS };
  } catch {
    throw refusal();
  }
}
