/**
 * Limits of the MCP session endpoint that no longer exists. A service unit installed while they had
 * an effect still names them, and a refresh that fails its health check puts that unit back and starts
 * it with the new binary. So `start` accepts them for good, or such a service would stay down. Nothing
 * reads their values.
 */
export const RETIRED_MCP_SESSION_FLAGS: ReadonlySet<string> = new Set([
  "--mcp-claim-renewal-idle-minutes",
  "--mcp-session-idle-minutes",
  "--mcp-open-session-idle-minutes",
  "--mcp-reconnect-grace-seconds",
  "--mcp-drain-seconds",
  "--mcp-max-sessions",
  "--mcp-max-sessions-per-credential",
]);

/** The value of an option as the service grammar reads it: present, not blank, not another option. */
export function isCompleteOptionValue(value: string | undefined): value is string {
  return Boolean(value?.trim()) && !value!.startsWith("-") && !/[\0\r\n]/.test(value!);
}

/**
 * The retired options `start` was given, each named once, for its warning. An option without a value
 * is still refused: the argument after it would otherwise be taken for a setting of its own.
 */
export function retiredMcpSessionFlags(args: readonly string[], allowed = true): string[] {
  const found = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!RETIRED_MCP_SESSION_FLAGS.has(flag)) continue;
    if (!allowed) throw new Error(`${flag} no longer has any effect and is accepted only by start.`);
    if (!isCompleteOptionValue(args[index + 1])) throw new Error(`${flag} requires one value.`);
    found.add(flag);
    index += 1;
  }
  return [...found];
}
