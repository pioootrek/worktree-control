import { afterEach, describe, expect, it, vi } from "vitest";

import { BACKUP_OVERVIEW_BYTES } from "@/shared/contracts/backup-results";
import { pageLargeRequests } from "./large-request-gate";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { backupOperation, isBackupMutationId, type BackupClientOperationId } from "./project-reads-client";

// The installation backups (D3-11) on `/api/operations/<id>`: keys, single sending and the checked answer. Every text is synthetic.
const installation: OperationCredential = { kind: "installation", token: `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}` };
const AT = "2026-12-24T10:00:00.000Z", CONFIRMATION = "replace-entire-installation";
const COPY = "backup-0c4ed01e-0000-4000-8000-000000000001", OTHER = "backup-0c4ed01e-0000-4000-8000-000000000002";
const REQUEST = "e8ec0000-0000-4000-8000-000000000001", ANOTHER = "e8ec0000-0000-4000-8000-000000000002";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
function stub(answer: () => Response) {
  const fetch = vi.fn((_path: string, _init: RequestInit) => Promise.resolve(answer()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
afterEach(() => vi.unstubAllGlobals());

const copy = { id: COPY, createdAt: AT, sizeBytes: 10, compatibility: "supported", verification: "verified", protected: false };
const job = { operationId: REQUEST, backupId: COPY, state: "queued", createdAt: AT, finishedAt: null, error: null };
const restore = { operationId: REQUEST, backupId: COPY, state: "requested", createdAt: AT };
const preview = { backup: copy, scope: "entire-installation", applicationVersion: "0.2.0", schemaVersion: 63, attachments: 0, invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true };
const overview = {
  policy: { destinations: [{ id: "default" }], intervalSeconds: null, retainCount: 1, retainDays: 1, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, networkActions: [] },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle" }, copies: [copy], operations: [],
};
const restoring = { backupId: COPY, confirmation: CONFIRMATION };

describe("backupOperation", () => {
  it("knows its four writes, and not the offline one", () => {
    for (const operation of ["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"]) expect(isBackupMutationId(operation), operation).toBe(true);
    for (const operation of ["backup.remote_rebind", "backup.overview", "backup.preview", "__proto__", null]) expect(isBackupMutationId(operation), String(operation)).toBe(false);
  });

  it("sends a write once with its key and gives back the checked receipt", async () => {
    for (const [operation, input, answer] of [["backup.create", {}, job], ["backup.restore", restoring, restore]] as const) {
      const fetch = stub(() => json(200, answer));
      expect(await backupOperation(installation, operation, input, { idempotencyKey: "k1" })).toEqual(answer);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [path, init] = fetch.mock.calls[0]!;
      expect(path).toBe(`/api/operations/${operation}`);
      expect(new Headers(init.headers).get("idempotency-key")).toBe("k1");
      expect(JSON.parse(String(init.body))).toEqual(input);
    }
  });

  it("names an earlier request's key in the input of a status, never as the key of the read", async () => {
    const fetch = stub(() => json(200, { kind: "create", ...job }));
    await backupOperation(installation, "backup.status", { idempotencyKey: "k1", request: "create" });
    const [, init] = fetch.mock.calls[0]!;
    expect(new Headers(init.headers).has("idempotency-key")).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual({ idempotencyKey: "k1", request: "create" });
  });

  it("refuses what the contract does not take without a request", async () => {
    const fetch = stub(() => json(200, {}));
    const reasonOf = async (...call: Parameters<typeof backupOperation>) => (await failureOf(backupOperation(...call))).reason;
    expect(await reasonOf(installation, "backup.restore", { backupId: COPY })).toBe("invalid_input");
    expect(await reasonOf(installation, "backup.restore", { ...restoring, confirmation: "yes" })).toBe("invalid_input");
    expect(await reasonOf(installation, "backup.create", { idempotencyKey: "k1" })).toBe("invalid_input");
    expect(await reasonOf(installation, "backup.create", {}, { idempotencyKey: "a key" })).toBe("invalid_idempotency_key");
    expect(await reasonOf(installation, "backup.preview", { backupId: COPY }, { idempotencyKey: "k1" })).toBe("invalid_idempotency_key");
    for (const operation of ["backup.remote_rebind", "backup.delete", "__proto__"]) expect(await reasonOf(installation, operation as never, {}), operation).toBe("unknown_operation");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a sent write whose receipt is about something else as an unknown effect, and never repeats it", async () => {
    const transfer = { backupId: COPY, state: "pending", retryGeneration: 2 };
    for (const [operation, input, answer] of [
      ["backup.restore", restoring, { ...restore, backupId: OTHER }], ["backup.restore", restoring, { ...restore, backupId: null }],
      ["backup.remote_reupload", { backupId: COPY }, { ...transfer, backupId: OTHER }],
      ["backup.remote_retry", { backupId: COPY, generation: 2 }, { ...transfer, backupId: OTHER }],
      ["backup.remote_retry", { backupId: COPY, generation: 3 }, transfer],
    ] as const) {
      const fetch = stub(() => json(200, answer));
      expect(await failureOf(backupOperation(installation, operation, input, { idempotencyKey: "k1" })), operation).toMatchObject({ reason: "mismatched_response", effect: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("takes the transfer as it is now after a retry: moved on by a later one, or confirmed before it", async () => {
    const retry = { backupId: COPY, generation: 3 };
    for (const answer of [{ backupId: COPY, state: "pending", retryGeneration: 4 }, { backupId: COPY, state: "confirmed", retryGeneration: 0 }]) {
      stub(() => json(200, answer));
      expect(await backupOperation(installation, "backup.remote_retry", retry), answer.state).toEqual(answer);
    }
  });

  it("refuses a read about another copy, request or kind", async () => {
    const reasonOf = async (operation: BackupClientOperationId, input: object, answer: unknown) => { stub(() => json(200, answer)); return (await failureOf(backupOperation(installation, operation, input))).reason; };
    expect(await reasonOf("backup.preview", { backupId: OTHER }, preview)).toBe("mismatched_response");
    expect(await reasonOf("backup.status", { operationId: ANOTHER }, { kind: "create", ...job })).toBe("mismatched_response");
    expect(await reasonOf("backup.status", { idempotencyKey: "k1", request: "restore" }, { kind: "create", ...job })).toBe("mismatched_response");
  });

  it("takes an overview up to its own bound, on one of the page's large slots", async () => {
    const padded = (bytes: number) => stub(() => new Response(JSON.stringify(overview).padEnd(bytes), { headers: { "Content-Type": "application/json" } }));
    padded(BACKUP_OVERVIEW_BYTES);
    expect((await backupOperation(installation, "backup.overview", {})).copies).toEqual([copy]);
    padded(BACKUP_OVERVIEW_BYTES + 1);
    expect((await failureOf(backupOperation(installation, "backup.overview", {}))).reason).toBe("malformed_response");

    const free: Array<() => void> = [];
    const holders = [0, 1].map(() => pageLargeRequests.run("high", undefined, () => new Promise<void>(resolve => { free.push(resolve); })));
    await vi.waitFor(() => expect(free).toHaveLength(2));
    const fetch = stub(() => json(200, overview));
    const waiting = backupOperation(installation, "backup.overview", {}, { priority: "low" });
    await vi.waitFor(() => expect(pageLargeRequests.state).toEqual({ held: 2, waiting: 1 }));
    expect(fetch).not.toHaveBeenCalled();
    // A preview is small: a long check of a copy never keeps another view from its answer.
    stub(() => json(200, preview));
    expect(await backupOperation(installation, "backup.preview", { backupId: COPY })).toEqual(preview);
    stub(() => json(200, overview));
    for (const release of free) release();
    await Promise.all([...holders, waiting]);
    expect(pageLargeRequests.state).toEqual({ held: 0, waiting: 0 });
  });

  it("never puts an answer's text into an error", async () => {
    for (const answer of [{ ...job, path: "/FAKE_LEAK" }, { ...job, principal: "FAKE_LEAK" }]) {
      stub(() => json(200, answer));
      const failure = await failureOf(backupOperation(installation, "backup.create", {}));
      expect(failure).toMatchObject({ reason: "malformed_response", effect: "unknown" });
      expect(JSON.stringify(failure) + failure.message).not.toContain("FAKE_");
    }
  });
});
