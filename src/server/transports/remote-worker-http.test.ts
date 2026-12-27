import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import type { RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { HttpRemoteWorkerTransport, RemoteWorkerRefusedError } from "./remote-worker-http";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

const TOKEN = `wsi_${"a".repeat(64)}`;
const report: RemoteWorkerReport = { attemptId: "attempt", localRunId: "run", sequence: 2, phase: "running", logs: [] };
const poll = { version: 2, assignments: [], cancellations: ["attempt"] };
interface Answer { status?: number; headers?: Record<string, string>; body: string }
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Answer => ({ status, headers, body: JSON.stringify(value) });
const refusal = (status: number, reason: string, retry: string, headers?: Record<string, string>) =>
  json({ error: { category: "forbidden", status, reason, retry, effect: null } }, status, headers);

async function broker(answer: () => Answer | null, credential: () => string | null = () => TOKEN) {
  const seen: Array<{ method?: string; path?: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      seen.push({ method: request.method, path: request.url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      const reply = answer();
      if (!reply) { request.socket.destroy(); return; }
      response.writeHead(reply.status ?? 200, reply.headers); response.end(reply.body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, transport: new HttpRemoteWorkerTransport(origin, "worker", credential, true) };
}
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (error: unknown) => error as Error);

it("polls and reports over the two worker operations with the bearer of the moment", async () => {
  let token: string | null = TOKEN;
  const answers = [json(poll), json({ version: 2, acceptedSequence: 2 }), json(poll)];
  const { seen, transport } = await broker(() => answers.shift()!, () => token);
  expect(await transport.poll()).toEqual(poll);
  await transport.report(report);
  token = "a-rotated-credential-value";
  await transport.poll();
  expect(seen.map(({ method, path, headers }) => [method, path, headers.authorization, headers["content-type"], headers.origin, headers.cookie])).toEqual([
    ["POST", "/api/operations/worker.poll", `Bearer ${TOKEN}`, "application/json", undefined, undefined],
    ["POST", "/api/operations/worker.report", `Bearer ${TOKEN}`, "application/json", undefined, undefined],
    ["POST", "/api/operations/worker.poll", `Bearer ${token}`, "application/json", undefined, undefined],
  ]);
  expect(seen.map(({ body }) => JSON.parse(body))).toEqual([{ version: 2, workerId: "worker" }, { version: 2, workerId: "worker", report }, { version: 2, workerId: "worker" }]);
});

it("sends no Authorization header without a credential, and no request with a malformed one", async () => {
  let token: string | null = null;
  const { seen, transport } = await broker(() => json(poll), () => token);
  await transport.poll();
  expect(seen[0]!.headers).not.toHaveProperty("authorization");
  for (token of ["short", "a credential with spaces", `${TOKEN}\r\nX-Injected: 1`, "x".repeat(2049)]) {
    const error = await failure(transport.poll());
    expect(error.message).toBe("invalid_worker_credential");
    expect(String(error.stack)).not.toContain(token);
  }
  expect(seen).toHaveLength(1);
  const unreadable = await broker(() => json(poll), () => { throw new Error("EACCES /private/credential"); });
  const error = await failure(unreadable.transport.poll());
  expect(error).toMatchObject({ message: "invalid_worker_credential", credentialUnusable: true });
  expect(String(error.stack)).not.toContain("/private");
  expect(unreadable.seen).toEqual([]);
});

it("carries category, reason, retry and Retry-After of a refusal, and never the credential", async () => {
  const answers = [refusal(429, "rate_limited", "retry", { "Retry-After": "7" }), refusal(403, "permission_denied", "none", { "Retry-After": "tomorrow" }), refusal(401, "invalid_credential", "reauthenticate")];
  const { transport } = await broker(() => answers.shift()!);
  const errors = [await failure(transport.poll()), await failure(transport.report(report)), await failure(transport.poll())];
  expect(errors.every(error => error instanceof RemoteWorkerRefusedError)).toBe(true);
  expect(errors).toMatchObject([
    { status: 429, category: "forbidden", reason: "rate_limited", retry: "retry", retryAfterSeconds: 7 },
    { status: 403, reason: "permission_denied", retry: "none", retryAfterSeconds: null },
    { status: 401, reason: "invalid_credential", retry: "reauthenticate", retryAfterSeconds: null },
  ]);
  for (const error of errors) expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(TOKEN);
});

it.each([
  ["a proxy's page", { status: 502, body: `<html>${TOKEN}</html>` }],
  ["an envelope of another status", { ...refusal(403, "permission_denied", "none"), status: 502 }],
  ["an endless page", { status: 502, body: "x".repeat(300 * 1024) }],
] as const)("knows only the status of %s", async (_label, answer) => {
  const { transport } = await broker(() => answer);
  const error = await failure(transport.poll());
  expect(error).toMatchObject({ name: "RemoteWorkerRefusedError", status: 502, category: null, reason: "unrecognized_answer", retry: null });
  expect(error.message).not.toContain(TOKEN);
});

it.each([
  ["a dropped connection", null],
  ["an answer beyond 256 KiB", { body: " ".repeat(257 * 1024) + JSON.stringify(poll) }],
  ["text that is not JSON", { body: "ok" }],
  ["another protocol version", json({ ...poll, version: 1 })],
  ["an unknown field", json({ ...poll, token: "x" })],
  ["a redirect", { status: 307, headers: { Location: "http://127.0.0.1:9/" }, body: "" }],
] as const)("treats %s as a lost answer, not as a refusal", async (_label, answer) => {
  const { seen, transport } = await broker(() => answer);
  const error = await failure(transport.poll());
  expect(error).not.toBeInstanceOf(RemoteWorkerRefusedError);
  expect(error).not.toHaveProperty("status");
  expect(seen).toHaveLength(1);
});

it("takes a report for delivered only once its sequence is acknowledged, a repeated one included", async () => {
  const answers = [1, 2, 3].map(acceptedSequence => json({ version: 2, acceptedSequence }));
  const { seen, transport } = await broker(() => answers.shift()!);
  expect((await failure(transport.report(report))).message).toBe("report_not_acknowledged");
  await transport.report(report);
  await transport.report(report);
  expect(new Set(seen.map(({ body }) => body)).size).toBe(1);
});
