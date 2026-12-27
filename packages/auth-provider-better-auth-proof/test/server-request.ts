import { EventEmitter } from "node:events";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { PassThrough, Readable, Writable } from "node:stream";
import { expect } from "vitest";

/** Exercise Node's installed request handler without listening or reserving a port. A null `token` sends no credential. */
export function request(server: Server, path: string, token: string | null, body?: string, options: { autoFinish?: boolean; destroyed?: boolean } = {}) {
  const sent = { host: "controller.test", ...(token === null ? {} : { authorization: `Bearer ${token}` }), "content-type": "application/json" };
  const incoming = Object.assign(new PassThrough(), { method: "POST", url: path, headers: sent, rawHeaders: Object.entries(sent).flat(), socket: { remoteAddress: "127.0.0.1" } });
  const headers = new Map<string, unknown>();
  let status = 0, ended = false;
  let finish!: (value: { status: number; headers: Map<string, unknown>; body: Record<string, unknown> }) => void;
  const completed = new Promise<{ status: number; headers: Map<string, unknown>; body: Record<string, unknown> }>(resolve => { finish = resolve; });
  const events = new EventEmitter();
  const response = Object.assign(events, {
    headersSent: false,
    destroyed: options.destroyed ?? false,
    writableEnded: false,
    writableFinished: false,
    setHeader(name: string, value: unknown) { headers.set(name.toLowerCase(), value); },
    writeHead(code: number, values: Record<string, unknown> = {}) { status = code; this.headersSent = true; for (const [name, value] of Object.entries(values)) headers.set(name.toLowerCase(), value); return this; },
    end(value: string) { ended = true; this.writableEnded = true; finish({ status, headers, body: JSON.parse(value) }); if (options.autoFinish !== false) { this.writableFinished = true; events.emit("finish"); } },
    destroy() { if (!this.destroyed) throw new Error("Unexpected destroyed proof response"); },
  });
  server.emit("request", incoming as unknown as IncomingMessage, response as unknown as ServerResponse);
  if (body !== undefined) incoming.end(body);
  return { completed, send: (value: string) => incoming.end(value),
    finish: () => { response.writableFinished = true; events.emit("finish"); },
    disconnect: () => { response.destroyed = true; events.emit("close"); },
    get ended() { return ended; } };
}

/** The actual operations MCP adapter and SDK, fed in memory. Resolves once the adapter has given back its request lease. */
export async function exchange(adapter: { handle(request: IncomingMessage, response: ServerResponse): unknown }, token: string, handle?: string, message?: object) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" };
  if (handle) headers["mcp-session-id"] = handle;
  const request = Object.assign(Readable.from(message ? [Buffer.from(JSON.stringify(message))] : []), {
    method: message ? "POST" : "DELETE", url: "/mcp/operations", headers, rawHeaders: Object.entries(headers).flat(),
  });
  const reply = new Headers();
  let status = 0, text = "";
  const response = Object.assign(new Writable({ write(chunk, _encoding, done) { text += chunk.toString(); done(); } }), {
    setHeader(name: string, value: string) { reply.set(name, value); },
    writeHead(code: number) { status = code; },
  });
  await adapter.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  expect(text.includes(token)).toBe(false);
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status, body: body as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> }; error?: unknown } | null, handle: reply.get("Mcp-Session-Id") };
}
