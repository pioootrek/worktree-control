import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runDevVaultCommand } from "./dev-vault";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function signingKey() {
  const root = mkdtempSync(join(tmpdir(), "dev-vault-cli-")); roots.push(root);
  const path = join(root, "fake-signing-key"), pair = generateKeyPairSync("ed25519");
  writeFileSync(path, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return { path, pair };
}
const stdin = (body: unknown) => (async function* () { yield JSON.stringify(body); })();

// Owner sessions and owner proofs were retired (D3-1a). The CLI refuses the old owner flow
// itself, whatever the token is: it no longer has a key reader or signer, and it stops
// before reading stdin or making a request.
it.each([
  ["a current agent token", "fake-agent-token"],
  ["the installation token", "fake-installation-token"],
  ["a retired owner session", "wts_retired-owner-session-never-issued"],
  ["no token", undefined],
])("refuses an owner key file with %s before reading the key, stdin or the network", async (_name, token) => {
  const { path } = signingKey();
  const command = { operation: "import", environment: "DEV", projectId: randomUUID(), operationId: randomUUID(), dotenv: "FAKE_CLI_NAME=FAKE_CLI_VALUE" };
  const send = vi.fn<typeof fetch>();
  let read = false;
  const input = (async function* () { read = true; yield JSON.stringify({ command }); })();
  const output: string[] = [];
  const failure = await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], {
    environment: { ...(token ? { WORKTREE_CONTROL_DEV_VAULT_TOKEN: token } : {}), WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE: path },
    input, fetch: send, write: line => output.push(line), warn: () => undefined,
  }).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("owner signing is retired");
  for (const value of ["FAKE_CLI_NAME", "FAKE_CLI_VALUE", path, ...(token ? [token] : [])]) expect((failure as Error).message).not.toContain(value);
  expect(send).not.toHaveBeenCalled();
  expect(read).toBe(false);
  expect(output).toEqual([]);
});

it("refuses a pre-signed owner proof in stdin without sending it", async () => {
  const command = { operation: "list", environment: "DEV", projectId: randomUUID(), operationId: randomUUID() };
  const proof = { issuedAt: new Date().toISOString(), signature: Buffer.alloc(64, 7).toString("base64") };
  const send = vi.fn<typeof fetch>();
  const output: string[] = [];
  await expect(runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-agent-token" },
    input: stdin({ command, proof }), fetch: send, write: line => output.push(line), warn: () => undefined })).rejects.toThrow("owner signing is retired");
  expect(send).not.toHaveBeenCalled();
  expect(output).toEqual([]);
});

it("does not send credentials to redirects, insecure remote endpoints, or fall back to installation tokens", async () => {
  const send = vi.fn<typeof fetch>();
  for (const endpoint of ["http://remote.example", "https://example.test/path", "https://user:pass@example.test", "https://example.test?token=fake"]) {
    await expect(runDevVaultCommand(["--endpoint", endpoint], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-token" }, fetch: send, warn: () => undefined })).rejects.toThrow();
  }
  await expect(runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_TOKEN: "fake-installation" }, fetch: send, warn: () => undefined })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("sends a current agent's token-only request unsigned, with no identity lookup or key", async () => {
  const command = { operation: "requests", environment: "DEV", projectId: randomUUID(), operationId: randomUUID() };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ result: { requests: [], grants: [] } }));
  const output: string[] = [];
  await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-agent-token" },
    input: stdin({ command }), fetch: send, write: line => output.push(line), warn: () => undefined });
  expect(send).toHaveBeenCalledTimes(1);
  const [target, init] = send.mock.calls[0];
  expect(new URL(String(target)).pathname).toBe("/api/dev-vault");
  expect(new Headers(init!.headers).get("Authorization")).toBe("Bearer fake-agent-token");
  expect(init!.redirect).toBe("error");
  expect(JSON.parse(init!.body as string)).toEqual({ command });
  expect(output).toHaveLength(1);
});

it("reports a refused agent request with fixed text and no request value", async () => {
  const command = { operation: "request", environment: "DEV", projectId: randomUUID(), operationId: randomUUID(), profileId: randomUUID(), revision: 1,
    permission: "write", source: "inline-dotenv", dotenv: "FAKE_CLI_NAME=FAKE_CLI_VALUE" };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ code: "vault_denied" }, { status: 403 }));
  const output: string[] = [];
  const failure = await runDevVaultCommand(["--endpoint", "http://127.0.0.1:3410"], { environment: { WORKTREE_CONTROL_DEV_VAULT_TOKEN: "fake-agent-token" },
    input: stdin({ command }), fetch: send, write: line => output.push(line), warn: () => undefined }).then(() => null, (error: unknown) => error);
  expect((failure as Error).message).toContain("DEV vault request failed");
  for (const value of ["FAKE_CLI_NAME", "FAKE_CLI_VALUE", "fake-agent-token"]) expect((failure as Error).message).not.toContain(value);
  expect(send.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/api/dev-vault"]);
  expect(output).toEqual([]);
});
