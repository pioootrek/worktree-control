import { RUNTIME_METRICS_RESPONSE_BYTES } from "../server/transports/runtime-limits";
import { resolveAppPaths } from "../server/paths";
import { parseClaimInput, type ClaimOperationId } from "../shared/contracts/claims";
import { parseClaimResult } from "../shared/contracts/claim-results";
import { parseRuntimeInput, type RuntimeOperationId } from "../shared/contracts/runtime-operations";
import { parseRuntimeResult } from "../shared/contracts/runtime-results";
import { knowledgeInputRefusal, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

const verbs = {
  claim: { acquire: "claim.acquire", renew: "claim.renew", release: "claim.release", "force-release": "claim.force_release" },
  runtime: { start: "runtime.start", restart: "runtime.restart", stop: "runtime.stop", switch: "runtime.switch",
    "force-stop": "runtime.force_stop", metrics: "runtime.metrics" },
} as const;

type Family = keyof typeof verbs;
const fields = new Map([
  ["--worktree", "worktreePath"], ["--reason", "reason"], ["--ttl-seconds", "ttlSeconds"],
  ["--expected-mapping-version", "expectedMappingVersion"], ["--claim-id", "claimId"],
  ["--limit", "limit"], ["--cursor", "cursor"],
]);

/** One positional registration except for metrics. Values, including paths and cursors, are opaque. */
export function parseRuntimeCommand(family: Family, args: readonly string[]) {
  const commands: Readonly<Record<string, ClaimOperationId | RuntimeOperationId>> = verbs[family];
  const verb = args[0];
  const invalid = () => knowledgeInputRefusal(!(family === "runtime" && verb === "metrics"), "invalid_request",
    family === "claim" ? "invalid_claim_input" : "invalid_runtime_input");
  if (!verb || !Object.hasOwn(commands, verb)) throw invalid();
  const operation = commands[verb]!;
  const read = operation === "runtime.metrics";
  const raw: Record<string, unknown> = {};
  if (!read) {
    if (!args[1] || args[1].startsWith("--")) throw invalid();
    raw.registrationId = args[1];
  }
  const flags = new Map<string, string>();
  for (let index = read ? 1 : 2; index < args.length; index += 2) {
    const flag = args[index]!, value = args[index + 1];
    if (value === undefined || flags.has(flag)) throw invalid();
    flags.set(flag, value);
    if (flag === "--data-dir" || flag === "--state-dir") {
      if (!value) throw invalid();
      continue;
    }
    if (flag === "--idempotency-key" && !read) {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw invalid();
      continue;
    }
    const field = fields.get(flag);
    if (!field) throw invalid();
    if (field === "ttlSeconds" || field === "expectedMappingVersion" || field === "limit") {
      if (!/^[1-9][0-9]{0,15}$/.test(value)) throw invalid();
      raw[field] = Number(value);
    } else raw[field] = value;
  }
  const options = { dataDir: flags.get("--data-dir"), stateDir: flags.get("--state-dir"), key: flags.get("--idempotency-key") };
  try {
    if (isClaim(operation)) {
      const input = parseClaimInput(operation, raw);
      return { operation, input, ...options, success: (value: unknown) => {
        try { parseClaimResult(operation, input, value); return true; } catch { return false; }
      } };
    }
    const input = parseRuntimeInput(operation, raw);
    return { operation, input, ...options, success: (value: unknown) => {
      try { parseRuntimeResult(operation, input, value); return true; } catch { return false; }
    } };
  } catch { throw invalid(); }
}

function isClaim(id: ClaimOperationId | RuntimeOperationId): id is ClaimOperationId { return id.startsWith("claim."); }

export async function runRuntimeCommand(family: Family, args: readonly string[], output: ThreadsCreateOutput): Promise<void> {
  const { operation, input, dataDir, stateDir, key, success } = parseRuntimeCommand(family, args);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (operation === "runtime.metrics") {
    return runOnlineRead({ path: "/api/operations/runtime.metrics", maxResponseBytes: RUNTIME_METRICS_RESPONSE_BYTES, input: { ...input }, success }, paths, output.write);
  }
  return runLifecycleMutation({ operation, input: { ...input }, key, success }, paths, output);
}
