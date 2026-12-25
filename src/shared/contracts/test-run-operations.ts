import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import { copyConfigurationData, presetId, registrationId } from "./configuration-fields";

/**
 * D3-7, dispositions 3.6 (without `test_preset.list`, which D3-6 mounted)
 * and the two test-queue rows of 3.7: fourteen operations. Browser-safe: it
 * imports only zod and other shared contracts.
 *
 * A run is addressed by `runId` alone; the runner resolves its registration.
 * A project-wide read addresses a registration. No input names a claim, a
 * holder, a session, an owner, a token, a response mode, a requester or a
 * project ID: strict schemas refuse them. The idempotency key is the runner's
 * request option, never an input field. `test_run.lookup_intent` names the
 * key of the enqueue it looks for as `originalKey`, because MCP reserves
 * `idempotencyKey` for the request itself.
 *
 * `parseTestRunInput` copies the raw input once, bounded, into plain JSON
 * data (the rules of `copyConfigurationData`) before a schema sees it. Every
 * refusal is the same plain `Error` with `TEST_RUN_INVALID_INPUT`.
 */

export const TEST_RUN_INVALID_INPUT = "invalid_test_run_input";
export const TEST_RUN_LOGS_DEFAULT_LIMIT = 40;
export const TEST_RUN_LOGS_MAX_LIMIT = 200;
export const TEST_RUN_HISTORY_MAX_LIMIT = 50;
export const TEST_RUN_HISTORY_WINDOW_MS = 31 * 24 * 60 * 60_000;
export const TEST_RUN_WAIT_DEFAULT_MS = 10_000;
export const TEST_RUN_WAIT_MAX_MS = 20_000;
export const TEST_RUN_ADMIN_STOP_DEFAULT_WAIT_MS = 30_000;
export const TEST_RUN_ADMIN_STOP_MAX_WAIT_MS = 120_000;
export const TEST_QUEUE_MIN_LIMIT = 1;
export const TEST_QUEUE_MAX_LIMIT = 16;
/** The runner's key grammar (`runner.ts`); a lookup can only match a key the runner accepted. */
export const TEST_RUN_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Caller arguments for a preset, as separate argv elements. Shape bounds only:
 * the repository's per-preset allowlist decides which flags and values pass.
 * An empty list is refused so that "no arguments" has one representation.
 */
const testPresetArgsSchema = z.array(z.string().min(1).max(256)).min(1).max(32);
export const runId = z.string().uuid();
const worktreePath = z.string().refine(isClaimWorktreePath);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
/** The opaque wait cursor: 1–128 well-formed code units without C0, DEL or C1 controls. */
export const testRunCursor = z.string().min(1).max(128).refine(value => !CONTROL.test(value));
const digest = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:+/=-]+$/);

/** Exact identities, as `history-input.ts` matches them. */
const filters = {
  registrationId, from: timestamp, to: timestamp,
  presetId: presetId.optional(), worktreePath: worktreePath.optional(),
  head: digest.optional(), statusDigest: digest.optional(), dirty: z.boolean().optional(),
  processOutcome: z.enum(["passed", "failed", "cancelled", "timed_out", "interrupted", "unknown"]).optional(),
  attribution: z.enum(["pending", "observed_match", "changed", "uncertain", "legacy_unknown"]).optional(),
};
const window = (value: { from: string; to: string }) => Date.parse(value.to) >= Date.parse(value.from)
  && Date.parse(value.to) - Date.parse(value.from) <= TEST_RUN_HISTORY_WINDOW_MS;
const run = z.strictObject({ runId });
const reason = z.string().trim().min(3).max(200).refine(value => !CONTROL.test(value));

/** Strict schemas keyed by full operation ID, in the catalogue's row order. */
export const testRunSchemas = Object.freeze({
  "test_run.enqueue": z.strictObject({
    registrationId, worktreePath, presetId, args: testPresetArgsSchema.optional(),
    expectedMappingVersion: version.optional(),
    // The caller's own claim on the worktree, when it holds one. The server
    // still resolves the slot and refuses a reservation it does not hold.
    reservationId: z.string().uuid().optional(),
  }),
  "test_run.read": z.strictObject({ runId, compact: z.boolean().default(false) }),
  "test_run.logs": z.strictObject({
    runId, limit: z.number().int().min(1).max(TEST_RUN_LOGS_MAX_LIMIT).default(TEST_RUN_LOGS_DEFAULT_LIMIT),
  }),
  "test_run.cancel": run,
  "test_run.wait": z.strictObject({
    runId, cursor: testRunCursor, timeoutMs: z.number().int().min(1).max(TEST_RUN_WAIT_MAX_MS).default(TEST_RUN_WAIT_DEFAULT_MS),
  }),
  "test_run.history_list": z.strictObject({
    ...filters,
    /** Only runs that are queued or running, found without scanning the finished ones. */
    active: z.literal(true).optional(),
    limit: z.number().int().min(1).max(TEST_RUN_HISTORY_MAX_LIMIT).default(TEST_RUN_HISTORY_MAX_LIMIT),
    cursor: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_.-]+$/).optional(),
  }).refine(window),
  "test_run.summary": run,
  "test_run.metrics": z.strictObject(filters).refine(window),
  "test_run.compare": z.strictObject({ leftRunId: runId, rightRunId: runId }),
  "test_run.lookup_intent": z.strictObject({
    registrationId, worktreePath, presetId, originalKey: z.string().regex(TEST_RUN_KEY_PATTERN),
    args: testPresetArgsSchema.optional(),
  }),
  "test_run.admin_inspect": run,
  "test_run.admin_stop": z.strictObject({
    runId, reason,
    waitMs: z.number().int().min(0).max(TEST_RUN_ADMIN_STOP_MAX_WAIT_MS).default(TEST_RUN_ADMIN_STOP_DEFAULT_WAIT_MS),
  }),
  "test_queue.read": z.strictObject({}),
  "test_queue.set": z.strictObject({
    limit: z.number().int().min(TEST_QUEUE_MIN_LIMIT).max(TEST_QUEUE_MAX_LIMIT),
    // Omitted keeps the stored setting.
    shortRunSlot: z.boolean().optional(),
  }),
});

export type TestRunOperationId = keyof typeof testRunSchemas;
export const testRunOperationIds = Object.freeze(Object.keys(testRunSchemas) as TestRunOperationId[]);
/** Retained writes (dispositions: enqueue, cancel, admin_stop) and the queue setting. */
export const testRunMutationIds = Object.freeze([
  "test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set",
] as const satisfies readonly TestRunOperationId[]);
export type TestRunMutationId = (typeof testRunMutationIds)[number];
type TestRunInputs = { [K in TestRunOperationId]: z.output<(typeof testRunSchemas)[K]> };
export type TestRunInput<N extends TestRunOperationId> = TestRunInputs[N];
export type TestRunRequest = { [N in TestRunOperationId]: { operation: N; input: TestRunInput<N> } }[TestRunOperationId];

export function isTestRunOperationId(name: unknown): name is TestRunOperationId {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(testRunSchemas, name);
}

/**
 * Validates one input and returns fresh JSON data with defaults applied.
 * The message never carries the input, a Zod issue or a nested exception.
 */
export function parseTestRunInput<N extends TestRunOperationId>(name: N, raw: unknown): TestRunInput<N> {
  try {
    if (isTestRunOperationId(name)) {
      const schema: z.ZodType = testRunSchemas[name];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return JSON.parse(JSON.stringify(result.data)) as TestRunInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(TEST_RUN_INVALID_INPUT);
}
