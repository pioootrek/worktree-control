import { afterEach, describe, expect, it, vi } from "vitest";

import type { RemoteInput } from "@/shared/contracts/remote-operations";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { cancelRemoteRequest, projectStatus, projectWorkers, registerWorker, remoteRequests } from "./project-reads-client";

// The workers of a project (D3-12) on `/api/operations/<id>`: what `project.status` names, and one registration under its key. Every text is synthetic.
const installation: OperationCredential = { kind: "installation", token: `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}` };
const AT = "2026-12-26T10:00:00.000Z", PROJECT = "p-web";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
function stub(...answers: unknown[]) {
  let next = 0;
  const fetch = vi.fn((_path: string, _init: RequestInit) => {
    const answer = answers[Math.min(next++, answers.length - 1)];
    return Promise.resolve(answer instanceof Response ? answer : json(200, answer));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
const bodyOf = (fetch: ReturnType<typeof stub>, call = 0): unknown => JSON.parse(String(fetch.mock.calls[call]![1].body));
afterEach(() => vi.unstubAllGlobals());

const worker = { workerId: "office", name: "Office", presetIds: ["node:test"], lastContactAt: AT, connected: true, ready: true, accountId: "agent-ci" };
const status = (extra: object = {}) => ({ projectId: PROJECT, name: "Web", status: "active", revision: 1, writable: true, compact: false, registrations: [], registrationsTruncated: false, ...extra });

describe("projectWorkers", () => {
  it("gives the workers of the first detailed page, and null to a session that is not told", async () => {
    const other = { ...worker, workerId: "rack", lastContactAt: null, connected: false, ready: false, accountId: null };
    const fetch = stub(status({ workers: [worker, other] }));
    expect(await projectWorkers(installation, PROJECT)).toEqual([worker, other]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("/api/operations/project.status");
    expect(bodyOf(fetch)).toEqual({ projectId: PROJECT, compact: false });

    const { accountId: _accountId, ...withoutAccount } = worker;
    void _accountId;
    stub(status({ workers: [withoutAccount] }));
    expect(await projectWorkers(installation, PROJECT)).toEqual([withoutAccount]);
    stub(status());
    expect(await projectWorkers(installation, PROJECT)).toBeNull();
  });

  it("refuses workers outside the contract, without a word of them", async () => {
    for (const workers of [
      [{ ...worker, path: "/FAKE_LEAK" }], [{ ...worker, presetIds: [] }], [{ ...worker, name: 7 }], [{ ...worker, workerId: "rack" }, worker], [worker, worker], {},
      Array.from({ length: 17 }, (_, index) => ({ ...worker, workerId: `w-${String(index).padStart(2, "0")}` })),
    ]) {
      stub(status({ workers }));
      const failure = await failureOf(projectWorkers(installation, PROJECT));
      expect(failure.reason, JSON.stringify(workers)).toBe("malformed_response");
      expect(JSON.stringify(failure) + failure.message).not.toContain("FAKE_");
    }
    stub(status({ projectId: "p-other", workers: [worker] }));
    expect((await failureOf(projectWorkers(installation, PROJECT))).reason).toBe("mismatched_response");
  });

  it("a detail read keeps them beside the registrations", async () => {
    stub(status({ workers: [worker] }));
    expect((await projectStatus(installation, PROJECT)).workers).toEqual([worker]);
  });
});

describe("registerWorker", () => {
  const input: RemoteInput<"worker.register"> = { projectId: PROJECT, workerId: "office", name: "Office", presetIds: ["node:test", "node:lint"], accountId: "agent-ci" };
  const receipt = { workerId: "office", name: "Office", projectId: PROJECT, presetIds: ["node:lint", "node:test"], accountId: "agent-ci", generation: 1 };
  const key = { idempotencyKey: "k1" };

  it("sends one registration with its key and gives back the checked receipt", async () => {
    const fetch = stub(receipt);
    expect(await registerWorker(installation, input, key)).toEqual(receipt);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/worker.register");
    expect(new Headers(init.headers).get("idempotency-key")).toBe("k1");
    expect(bodyOf(fetch)).toEqual(input);
  });

  it("takes a withdrawal and a worker of the installation", async () => {
    const { accountId: _accountId, ...withdrawal } = { ...input, presetIds: [] };
    void _accountId;
    stub({ ...receipt, presetIds: [], accountId: null });
    expect((await registerWorker(installation, withdrawal, key)).presetIds).toEqual([]);
  });

  it("refuses what the contract does not take without a request", async () => {
    const fetch = stub(receipt);
    for (const wrong of [{ ...input, workerId: "an id" }, { ...input, name: " Office" }, { ...input, presetIds: ["a", "a"] }, { ...input, token: "FAKE_LEAK" }]) {
      expect((await failureOf(registerWorker(installation, wrong as never, key))).reason, JSON.stringify(wrong)).toBe("invalid_input");
    }
    expect((await failureOf(registerWorker(installation, input, { idempotencyKey: "a key" }))).reason).toBe("invalid_idempotency_key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a receipt about something else as an unknown effect, and never repeats the request", async () => {
    for (const change of [{ workerId: "rack" }, { projectId: "p-other" }, { name: "Rack" }, { presetIds: ["node:test"] }, { accountId: null }, { accountId: "agent-b" }]) {
      const fetch = stub({ ...receipt, ...change });
      expect(await failureOf(registerWorker(installation, input, key)), JSON.stringify(change)).toMatchObject({ reason: "mismatched_response", effect: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    stub({ ...receipt, path: "/FAKE_LEAK" });
    const failure = await failureOf(registerWorker(installation, input, key));
    expect(failure).toMatchObject({ reason: "malformed_response", effect: "unknown" });
    expect(JSON.stringify(failure) + failure.message).not.toContain("FAKE_");
  });

  it("passes the controller's refusal on", async () => {
    stub(json(409, { error: { category: "conflict", status: 409, reason: "worker_executor_differs", retry: "none", effect: "not_started" } }));
    expect(await failureOf(registerWorker(installation, input, key))).toMatchObject({ category: "conflict", reason: "worker_executor_differs", effect: "not_started" });
  });
});

describe("remoteRequests", () => {
  const request = (requestId: string, change: object = {}) => ({
    requestId, projectId: PROJECT, workerId: "office", commitSha: "a".repeat(40), presetId: "node:test", phase: "pending", createdAt: AT, updatedAt: AT,
    own: true, cancellationRequested: false, executionUncertain: false, attempt: null, ...change,
  });
  const succeeded = { phase: "completed", attempt: { attemptId: "a1", phase: "succeeded", executedCommitSha: "a".repeat(40), failureKind: null, errorCode: null, acceptedAt: AT, lastReportedAt: AT, finishedAt: AT } };

  it("sends the search as it is, without a key, and gives back the page", async () => {
    const page = { items: [request("r2", succeeded), request("r1", succeeded)], nextCursor: "r1" };
    const fetch = stub(page), search = { projectId: PROJECT, mine: true, workerId: "office", succeeded: true, cursor: "r3" };
    expect(await remoteRequests(installation, search)).toEqual(page);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/remote_verification.list");
    expect(new Headers(init.headers).get("idempotency-key")).toBeNull();
    expect(bodyOf(fetch)).toEqual(search);
    stub({ items: [], nextCursor: null });
    expect(await remoteRequests(installation, { projectId: PROJECT })).toEqual({ items: [], nextCursor: null });
  });

  it("refuses a page that answers another search", async () => {
    for (const [search, change] of [[{}, { projectId: "p-other" }], [{ workerId: "office" }, { workerId: "rack" }], [{ mine: true }, { own: false }], [{ succeeded: true }, {}]] as const) {
      stub({ items: [request("r1", change)], nextCursor: null });
      expect((await failureOf(remoteRequests(installation, { projectId: PROJECT, ...search }))).reason, JSON.stringify(search)).toBe("mismatched_response");
    }
  });

  it("refuses a page outside the contract, without a word of it", async () => {
    const pages = [
      { items: [request("r1"), request("r1")], nextCursor: null }, { items: [request("r1")], nextCursor: "r0" }, { items: [], nextCursor: "r1" },
      { items: [request("r1", { submitter: "FAKE_LEAK" })], nextCursor: null }, { items: Array.from({ length: 21 }, (_, index) => request(`r${index}`)), nextCursor: null },
    ];
    for (const page of pages) {
      stub(page);
      const failure = await failureOf(remoteRequests(installation, { projectId: PROJECT }));
      expect(failure.reason, JSON.stringify(page).slice(0, 80)).toBe("malformed_response");
      expect(JSON.stringify(failure) + failure.message).not.toContain("FAKE_");
    }
  });

  it("refuses a search the contract does not take without a request", async () => {
    const fetch = stub({ items: [], nextCursor: null });
    for (const wrong of [{}, { projectId: PROJECT, cursor: "a b" }, { projectId: PROJECT, submitter: "FAKE_LEAK" }]) expect((await failureOf(remoteRequests(installation, wrong as never))).reason).toBe("invalid_input");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("cancelRemoteRequest", () => {
  const key = { idempotencyKey: "k1" }, receipt = { requestId: "r1", phase: "assigned", cancellationRequested: true };

  it("sends one cancellation with its key and says what is confirmed", async () => {
    const fetch = stub(receipt);
    expect(await cancelRemoteRequest(installation, "r1", key)).toEqual(receipt);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/remote_verification.cancel");
    expect(new Headers(init.headers).get("idempotency-key")).toBe("k1");
    expect(bodyOf(fetch)).toEqual({ requestId: "r1" });
  });

  it("never repeats one, and reports an answer about another request as an unknown effect", async () => {
    const fetch = stub({ ...receipt, requestId: "r2" });
    expect(await failureOf(cancelRemoteRequest(installation, "r1", key))).toMatchObject({ reason: "mismatched_response", effect: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const none = stub(receipt);
    expect((await failureOf(cancelRemoteRequest(installation, "an id", key))).reason).toBe("invalid_input");
    expect((await failureOf(cancelRemoteRequest(installation, "r1", { idempotencyKey: "a key" }))).reason).toBe("invalid_idempotency_key");
    expect(none).not.toHaveBeenCalled();
  });
});
