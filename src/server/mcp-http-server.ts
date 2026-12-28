import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { McpCoordinationDiagnostics, McpDiagnosticsSnapshot } from "@/shared/contracts/mcp-diagnostics";
import { projectCoordinationDiagnostics } from "./coordination-diagnostics";
import { createHttpServerCloser } from "./http-server-lifecycle";
import type { LogWriter } from "./log-writer";
import { McpDiagnostics } from "./mcp-diagnostics";
import { fallbackFailure, type OperationsHttpRuntime } from "./transports/operations-http";
import { createOperationsMcp } from "./transports/operations-mcp";

const REMOVED_ADDRESS = "The MCP address /mcp was removed. Add /operations to its end: /mcp/operations on the same host and port.";

export interface McpControllerServer {
  server: Server;
  /** Ends the accepted MCP work of the current authentication policy; clients must reconnect under the new one. */
  closeSessions(): Promise<void>;
  stopOperations(): void;
  /** Mounts `/mcp/operations` before the listener starts. */
  mountOperations(runtime: OperationsHttpRuntime): void;
  /**
   * The listener's connections, its requests to the removed address, the controller process and `coordination`, the
   * session budget of the configured operations runtime: `null` when no such
   * runtime reports it, when that read fails, or when this server is stopping.
   */
  diagnosticsSnapshot(): Promise<McpDiagnosticsSnapshot>;
  close(): Promise<void>;
}

function validOrigin(request: IncomingMessage, port: number): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:"
      && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
      && parsed.port === String(port);
  } catch {
    return false;
  }
}

/** A complete JSON-RPC refusal. It never reads the body: Node discards what a client still sends once the answer is out. */
function refuse(response: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

/** The removed address as a client was configured with it. Any other spelling is an unknown path like all others. */
function isRemovedAddress(target: string): boolean {
  const path = target.split("?", 1)[0];
  return path === "/mcp" || path === "/mcp/";
}

export function createMcpControllerServer(options: {
  port: number;
  operations?: OperationsHttpRuntime;
  logs?: Pick<LogWriter, "controller">;
}): McpControllerServer {
  let operationsRuntime = options.operations;
  let operations = operationsRuntime ? createOperationsMcp({ runtime: operationsRuntime }) : null;
  let stopped = false, completion: Promise<void> | undefined, policyClose: Promise<void> | undefined;
  const stopOperations = () => { stopped = true; operations?.stop(); };
  const diagnostics = new McpDiagnostics(options.logs);
  /**
   * Read from the runtime configured now: a policy close's recreated request
   * owner keeps that runtime and its one budget, so a draining owner's held
   * work stays visible. Never rejects.
   */
  const coordinationSnapshot = async (): Promise<McpCoordinationDiagnostics | null> => {
    const current = operationsRuntime;
    if (stopped || !current?.supported || !current.coordinationDiagnostics) return null;
    try {
      return projectCoordinationDiagnostics(await current.coordinationDiagnostics());
    } catch {
      return null;
    }
  };

  const server = createServer((request, response) => {
    // Claim the raw namespace first. The listener's Origin check and the adapter's stricter check both apply.
    if (operations?.claims(request)) {
      response.setHeader("Cache-Control", "no-store");
      if (validOrigin(request, options.port)) void operations.handle(request, response);
      // Outside admission: a write that throws terminates the response instead of throwing here.
      else fallbackFailure(response, { category: "forbidden", status: 403, reason: "origin_forbidden", retry: "none", effect: null });
      return;
    }
    // 410 and never 401: a client answers 401 by looking for a way to sign in, and no credential opens this address.
    if (isRemovedAddress(request.url ?? "")) {
      diagnostics.removedAddressRequested();
      return refuse(response, 410, REMOVED_ADDRESS);
    }
    refuse(response, 404, "MCP endpoint not found.");
  });

  server.on("connection", socket => {
    diagnostics.connection(1);
    socket.once("close", () => diagnostics.connection(-1));
  });
  const closeServer = createHttpServerCloser(server);
  return {
    server, stopOperations,
    mountOperations(runtime) {
      if (server.listening || operations || stopped || completion) throw new Error("mcp_operations_already_configured");
      operationsRuntime = runtime;
      operations = createOperationsMcp({ runtime });
    },
    async diagnosticsSnapshot() {
      return { ...diagnostics.snapshot(), coordination: await coordinationSnapshot() };
    },
    closeSessions() {
      if (policyClose) return policyClose;
      // Fence before the first await. Keep this owner installed until its real
      // work settles; no replacement may let capacity escape the drain.
      const owner = operations;
      owner?.stop();
      const current = (owner?.drain() ?? Promise.resolve()).then(() => {
        if (!stopped && operationsRuntime) operations = createOperationsMcp({ runtime: operationsRuntime });
      });
      policyClose = current;
      const clear = () => { if (policyClose === current) policyClose = undefined; };
      void current.then(clear, clear);
      return current;
    },
    close() {
      stopOperations();
      // One shutdown attempt and result for all callers; every part settles before it is reported.
      return completion ??= Promise.allSettled([closeServer(), operations?.drain(), policyClose]).then(results => {
        for (const result of results) if (result.status === "rejected") throw result.reason;
      });
    },
  };
}
