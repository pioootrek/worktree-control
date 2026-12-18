import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Ed25519DevVaultOwnerVerifier } from "../server/modules/dev-vault";
import { runDevVaultCommand } from "./dev-vault";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function signingKey() {
  const root = mkdtempSync(join(tmpdir(), "dev-vault-cli-")); roots.push(root);
  const path = join(root, "fake-signing-key"), pair = generateKeyPairSync("ed25519");
  writeFileSync(path, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return { path, pair };
}
/**
 * The identity report of a historical owner session. Owner sessions were
 * retired (D3-1a): a current controller refuses them and never reports one.
 * These mocks isolate the CLI's own signing (exact command, session binding,
 * controller clock) so the historical path's cryptography stays proven; the
 * refusals below use what a current controller does report.
 */
const historicalOwnerReport = (actor: { principalId: string; credentialId: string }, init?: ResponseInit) =>
  Response.json({ principal: { id: actor.principalId, kind: "owner" }, credential: { id: actor.credentialId, kind: "owner_session" } }, init);

it("signs an exact stdin command with a separate key after validating owner identity", async () => {
  const { path, pair } = signingKey();
  const actor = { principalId: randomUUID(), credentialId: randomUUID(), principalKind: "owner" as const, authenticationMethod: "owner_session" as const };
  const command = { operation: "list", environment: "DEV", projectId: randomUUID(), operationId: randomUUID() };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(historicalOwnerReport(actor))
    .mockResolvedValueOnce(Response.json({ result: { profiles: [] } }));
  const output: string[] = [];
  await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-token", WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE: path },
    input: (async function* () { yield JSON.stringify({ command }); })(), fetch: send, write: line => output.push(line), warn: () => undefined });
  const sent = JSON.parse(send.mock.calls[1][1]!.body as string);
  expect(new Ed25519DevVaultOwnerVerifier(() => pair.publicKey).verify(sent.command, actor, sent.proof, new Date().toISOString())).toBe("valid");
  expect(send.mock.calls[1][1]!.redirect).toBe("error");
  expect(output).toHaveLength(1);
});
it.each([2000, -2000, 120_000])("signs for the controller clock when the CLI clock differs by %i ms", async offset => {
  const { path, pair } = signingKey();
  const actor = { principalId: randomUUID(), credentialId: randomUUID(), principalKind: "owner" as const, authenticationMethod: "owner_session" as const };
  const command = { operation: "list", environment: "DEV", projectId: randomUUID(), operationId: randomUUID() };
  const serverNow = new Date("2026-10-27T12:00:00.999Z");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(serverNow.getTime() + offset);
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(historicalOwnerReport(actor, { headers: { Date: serverNow.toUTCString() } }))
    .mockResolvedValueOnce(Response.json({ result: { profiles: [] } }));
  await runDevVaultCommand(["--endpoint", "https://controller.example.test"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-token", WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE: path },
    input: (async function* () { yield JSON.stringify({ command }); })(), fetch: send, write: () => undefined, warn: () => undefined });
  const sent = JSON.parse(send.mock.calls[1][1]!.body as string);
  expect(new Ed25519DevVaultOwnerVerifier(() => pair.publicKey).verify(sent.command, actor, sent.proof, serverNow.toISOString())).toBe("valid");
});
it("does not send credentials to redirects, insecure remote endpoints, or fall back to installation tokens", async () => {
  const send = vi.fn<typeof fetch>();
  for (const endpoint of ["http://remote.example", "https://example.test/path", "https://user:pass@example.test", "https://example.test?token=fake"]) {
    await expect(runDevVaultCommand(["--endpoint", endpoint], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-token" }, fetch: send, warn: () => undefined })).rejects.toThrow();
  }
  await expect(runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_TOKEN: "fake-installation" }, fetch: send, warn: () => undefined })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it.each([
  ["a refused (retired) owner session", () => Response.json({ error: "invalid_credential" }, { status: 401 })],
  ["an agent token", () => Response.json({ principal: { id: randomUUID(), kind: "agent" }, credential: { id: randomUUID(), kind: "agent_token" } })],
  ["the installation token", () => Response.json({ principal: { id: "installation", kind: "installation" }, credential: null })],
  ["a human provider session", () => Response.json({ principal: { id: randomUUID(), kind: "human" }, credential: null })],
  ["a human claiming an owner session", () => Response.json({ principal: { id: randomUUID(), kind: "human" }, credential: { id: randomUUID(), kind: "owner_session" } })],
])("never signs or sends a Vault request for %s, and echoes no request value", async (_name, report) => {
  const { path } = signingKey();
  const command = { operation: "import", environment: "DEV", projectId: randomUUID(), operationId: randomUUID(), dotenv: "FAKE_CLI_NAME=FAKE_CLI_VALUE" };
  const send = vi.fn<typeof fetch>().mockImplementation(async input => new URL(String(input)).pathname === "/api/identity" ? report() : Response.json({ result: {} }));
  const output: string[] = [];
  const failure = await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-current-token", WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE: path },
    input: (async function* () { yield JSON.stringify({ command }); })(), fetch: send, write: line => output.push(line), warn: () => undefined }).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("DEV vault request failed");
  for (const value of ["FAKE_CLI_NAME", "FAKE_CLI_VALUE", "fake-current-token"]) expect((failure as Error).message).not.toContain(value);
  expect(send.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/api/identity"]);
  expect(output).toEqual([]);
});
it("sends a current agent's token-only request unsigned, with no identity lookup or key", async () => {
  const command = { operation: "requests", environment: "DEV", projectId: randomUUID(), operationId: randomUUID() };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ result: { requests: [], grants: [] } }));
  const output: string[] = [];
  await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-agent-token" },
    input: (async function* () { yield JSON.stringify({ command }); })(), fetch: send, write: line => output.push(line), warn: () => undefined });
  expect(send).toHaveBeenCalledTimes(1);
  const [target, init] = send.mock.calls[0];
  expect(new URL(String(target)).pathname).toBe("/api/dev-vault");
  expect(new Headers(init!.headers).get("Authorization")).toBe("Bearer fake-agent-token");
  expect(JSON.parse(init!.body as string)).toEqual({ command });
  expect(output).toHaveLength(1);
});
