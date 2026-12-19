import { DEV_VAULT_DISCLAIMER, devVaultRequestSchema } from "../shared/contracts/dev-vault";

export interface DevVaultCliDependencies {
  environment?: Readonly<Record<string, string | undefined>>;
  input?: AsyncIterable<string | Buffer>;
  fetch?: typeof fetch;
  write?: (line: string) => void;
  warn?: (line: string) => void;
}

/**
 * Owner sessions and owner proofs were retired (D3-1a); D3-9 replaces owner authority with the
 * `secrets` role. The CLI refuses the old owner flow itself, before it reads a key file, signs
 * anything or contacts the controller.
 */
const OWNER_SIGNING_RETIRED = "DEV vault owner signing is retired: unset WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE and send no proof. "
  + "Agent requests need only the agent token. See docs/dev-environment-vault.md; no request values are included in this error.";

type DevVaultRequest = ReturnType<typeof devVaultRequestSchema.parse>;

/** Reads at most 96 KiB of stdin JSON; `null` for anything oversized, malformed or outside the schema. */
async function readRequest(input: AsyncIterable<string | Buffer>): Promise<DevVaultRequest | null> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk); size += buffer.length;
    if (size > 96 * 1024) return null;
    chunks.push(buffer);
  }
  const parsed = devVaultRequestSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  return parsed.success ? parsed.data : null;
}

/** Online-only: CLI/TTY/filesystem presence never establishes owner authority. JSON is read from stdin. */
export async function runDevVaultCommand(args: string[], dependencies: DevVaultCliDependencies = {}): Promise<void> {
  const fail = (): never => { throw new Error("DEV vault request failed. See docs/dev-environment-vault.md; no request values are included in this error."); };
  const retired = (): never => { throw new Error(OWNER_SIGNING_RETIRED); };
  const environment = dependencies.environment ?? process.env;
  const write = dependencies.write ?? (line => process.stdout.write(`${line}\n`));
  (dependencies.warn ?? (line => process.stderr.write(`${line}\n`)))(DEV_VAULT_DISCLAIMER);
  if (args.length !== 2 || args[0] !== "--endpoint") throw new Error("Usage: vault --endpoint URL < request.json (DEV only)");
  let endpoint: URL;
  try {
    endpoint = new URL(args[1]);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/"
      || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)))) return fail();
  } catch { return fail(); }
  if (environment.WORKTREE_CONTROL_DEV_VAULT_OWNER_PRIVATE_KEY_FILE) return retired();
  const token = environment.WORKTREE_CONTROL_DEV_VAULT_TOKEN;
  if (!token) return fail();
  const send = dependencies.fetch ?? fetch;
  const body = await readRequest(dependencies.input ?? process.stdin).catch(() => null);
  if (!body) return fail();
  if (body.proof !== undefined) return retired();
  try {
    const response = await send(new URL("/api/dev-vault", endpoint), { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return fail();
    write(JSON.stringify(await response.json(), null, 2));
  } catch { return fail(); }
}
