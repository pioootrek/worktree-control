import { parseStrictProviderJson } from "../server/modules/authentication";
import { knowledgeInputRefusal, readBoundedText } from "./session-describe";

export type OperationStdin = AsyncIterable<unknown> & { destroy?(): void; isTTY?: boolean };

/** Read exactly one bounded JSON input before opening a lock or socket. */
export async function operationStdin<T>(args: readonly string[], stdin: OperationStdin, write: boolean, limit: number,
  invalid: () => Error, keyPattern: RegExp | undefined, parse: (raw: unknown) => T) {
  if (stdin.isTTY) throw invalid();
  const options = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (options.has(flag)) throw invalid();
    if (flag === "--input-stdin") { options.set(flag, ""); continue; }
    if (flag !== "--data-dir" && flag !== "--state-dir" && !(keyPattern && flag === "--idempotency-key")) throw invalid();
    const value = args[++i];
    if (!value || value.startsWith("--") || (flag === "--idempotency-key" && !keyPattern?.test(value))) throw invalid();
    options.set(flag, value);
  }
  if (!options.has("--input-stdin")) throw invalid();
  const tooLarge = () => knowledgeInputRefusal(write, "payload_too_large", "request_too_large");
  const text = await readBoundedText("-", limit, { tooLarge, unreadable: invalid, invalid }, stdin);
  const input = (() => {
    try { return parse(parseStrictProviderJson(text, { maxDepth: 8, maxFields: 128 })); }
    catch { throw invalid(); }
  })();
  if (Buffer.byteLength(JSON.stringify(input)) > limit) throw tooLarge();
  return { input, key: options.get("--idempotency-key"), dataDir: options.get("--data-dir"), stateDir: options.get("--state-dir") };
}
