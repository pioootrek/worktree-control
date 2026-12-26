import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createHttpServerCloser } from "@/server/http-server-lifecycle";
import { createOperationsHttp, fallbackFailure, type OperationsHttpRuntime } from "./operations-http";

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

/** A worker is a program on another machine: no browser, and no plain connection but the loopback fixture's. */
function transportRefusal(request: IncomingMessage, tls: boolean): "loopback_fixture_only" | "origin_forbidden" | null {
  if (!tls && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")) return "loopback_fixture_only";
  if (request.headers.origin) return "origin_forbidden";
  return null;
}

/** The worker listener, which serves operations and nothing else. HTTPS is mandatory except an explicit loopback fixture. */
export function createRemoteVerificationServer(options: {
  tls?: { key: Buffer; cert: Buffer };
  allowLoopbackHttpFixture?: boolean;
  operations?: OperationsHttpRuntime;
}) {
  if (!options.tls && !options.allowLoopbackHttpFixture) throw new Error("remote_https_required");
  let operations = options.operations ? createOperationsHttp({ runtime: options.operations, listener: "worker" }) : null;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const claimed = operations?.claims(request) === true;
    const refusal = transportRefusal(request, !!options.tls);
    if (refusal) {
      // A claimed refusal is outside admission: a write that throws terminates the response, so the
      // listener's catch never attempts a second response.
      if (claimed) fallbackFailure(response, { category: "forbidden", status: 403, reason: refusal, retry: "none", effect: null });
      else json(response, 403, { error: refusal });
      return;
    }
    if (claimed) { await operations!.handle(request, response); return; }
    json(response, 404, { error: "not_found" });
  };
  const listener = (request: IncomingMessage, response: ServerResponse) => { void handle(request, response).catch(() => { if (!response.headersSent) json(response, 500, { error: "remote_protocol_failed" }); else response.destroy(); }); };
  const server = options.tls ? createHttpsServer(options.tls, listener) : createHttpServer(listener);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 32;
  const closeServer = createHttpServerCloser(server);
  let completion: Promise<void> | undefined;
  const stopOperations = () => operations?.stop();
  return { server, stopOperations,
    mountOperations(runtime: OperationsHttpRuntime) {
      if (server.listening || operations || completion) throw new Error("worker_operations_already_configured");
      operations = createOperationsHttp({ runtime, listener: "worker" });
    },
    close() {
      stopOperations();
      return completion ??= Promise.all([closeServer(), operations?.drain()]).then(() => undefined);
    },
  };
}
