import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { AuthenticationMode } from "../server/modules/authentication";

export interface ServiceAccessRecord {
  pid: number;
  startedAt: string;
  version: string;
  dashboardEndpoint: string;
  localDashboardEndpoint?: string;
  publicDashboardEndpoint?: string;
  mcpEndpoint: string | null;
  /** The sign-in page. Records of earlier versions can carry a pairing secret here, so no command reads it back. */
  accessUrl: string;
  logDirectory: string;
  /** Absent in records written before authentication modes existed, which were legacy. */
  authenticationMode?: string;
}

export function writeServiceAccess(path: string, record: ServiceAccessRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, path);
}

export function readServiceAccess(path: string): ServiceAccessRecord | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<ServiceAccessRecord>;
    if (
      typeof value.pid !== "number" ||
      typeof value.startedAt !== "string" ||
      typeof value.version !== "string" ||
      typeof value.dashboardEndpoint !== "string" ||
      !(value.localDashboardEndpoint === undefined || typeof value.localDashboardEndpoint === "string") ||
      !(value.publicDashboardEndpoint === undefined || typeof value.publicDashboardEndpoint === "string") ||
      !(typeof value.mcpEndpoint === "string" || value.mcpEndpoint === null) ||
      typeof value.accessUrl !== "string" ||
      typeof value.logDirectory !== "string" ||
      !(value.authenticationMode === undefined || typeof value.authenticationMode === "string")
    ) return null;
    return value as ServiceAccessRecord;
  } catch {
    return null;
  }
}

export function publicDashboardEndpoint(record: ServiceAccessRecord): string {
  return record.publicDashboardEndpoint ?? record.dashboardEndpoint;
}

const SIGN_IN_MODES: ReadonlySet<unknown> = new Set<AuthenticationMode>(["open", "token", "better-auth"]);

/**
 * The sign-in page of a running service, or null when its record names no mode this version
 * supports. Built from the recorded origin alone, so the secret in an old record's access URL is
 * neither printed nor opened.
 */
export function serviceSignInUrl(record: ServiceAccessRecord): string | null {
  if (!SIGN_IN_MODES.has(record.authenticationMode)) return null;
  return `${new URL(publicDashboardEndpoint(record)).origin}/`;
}

export function removeServiceAccess(path: string, pid = process.pid): void {
  const current = readServiceAccess(path);
  if (!current || current.pid !== pid) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
