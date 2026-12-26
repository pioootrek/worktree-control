import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type CallToolRequest, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Test-only. */
export const heldCall = { name: "held_call", arguments: {} };

let execute: (() => Promise<unknown>) | undefined;

/**
 * The listener has no tool of its own, so nothing there can keep a call open.
 * In sessions created after this, `held_call` answers what the service's
 * `execute` returns, inside the runtime's own admission and accounting. Every
 * other name keeps its real answer.
 */
export function answerHeldCalls(service: { execute?: unknown }): void {
  execute = service.execute as typeof execute;
}

type Handler = (request: CallToolRequest, extra: unknown) => CallToolResult | Promise<CallToolResult>;
const registerCapabilities = Server.prototype.registerCapabilities;
Server.prototype.registerCapabilities = function (this: Server, capabilities) {
  registerCapabilities.call(this, capabilities);
  const held = execute;
  if (!capabilities.tools || !held) return;
  // The runtime has already put its own wrapper here: a replaced handler still runs within it.
  const register = this.setRequestHandler;
  this.setRequestHandler = ((schema: unknown, handler: Handler) => {
    const answer: Handler = async (request, extra) => request.params.name === heldCall.name
      ? { content: [{ type: "text", text: JSON.stringify(await held()) }] } : handler(request, extra);
    (register as (schema: unknown, handler: Handler) => void)(schema, schema === CallToolRequestSchema ? answer : handler);
  }) as typeof register;
};
