import { isIP } from "node:net";
import type { AuthenticationMode } from "@/server/modules/authentication";

export const WORKER_LISTENER_EXPOSED = "worker_listener_open_mode_exposed";

export class WorkerListenerExposureError extends Error {
  readonly code = WORKER_LISTENER_EXPOSED;
  constructor() {
    super(`${WORKER_LISTENER_EXPOSED}: in open mode anyone who reaches the worker listener can act as a worker. `
      + "Set listener.host to 127.0.0.1 or ::1, use token or better-auth mode, or accept the exposure with listener.acknowledgeOpenModeExposure: true.");
    this.name = "WorkerListenerExposureError";
  }
}

/**
 * Only 127.0.0.0/8 and ::1, written as an address. A name such as `localhost`
 * resolves outside this process, and an IPv4-mapped address is refused in
 * every form.
 */
export function isLiteralLoopback(host: string): boolean {
  if (isIP(host) === 4) return host.startsWith("127.");
  // The URL parser writes every spelling of one IPv6 address the same way and refuses a zone.
  return isIP(host) === 6 && URL.canParse(`http://[${host}]`) && new URL(`http://[${host}]`).hostname === "[::1]";
}

/** Owner decision 4(b), D3-12. `mode` is the active mode; every other one authenticates the worker and ignores the field. */
export function assertWorkerListenerExposure(listener: { host: string; acknowledgeOpenModeExposure: boolean }, mode: AuthenticationMode): "closed" | "acknowledged" {
  if (mode !== "open" || isLiteralLoopback(listener.host)) return "closed";
  if (!listener.acknowledgeOpenModeExposure) throw new WorkerListenerExposureError();
  return "acknowledged";
}
