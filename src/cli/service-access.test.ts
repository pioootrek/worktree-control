import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  publicDashboardEndpoint,
  readServiceAccess,
  removeServiceAccess,
  serviceSignInUrl,
  writeServiceAccess,
} from "./service-access";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("service access record", () => {
  it("stores the record owner-only and removes only the owning process record", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-access-"));
    directories.push(directory);
    const path = join(directory, "state", "access.json");
    const record = {
      pid: process.pid,
      startedAt: "2026-08-29T12:00:00.000Z",
      version: "1.2.3",
      dashboardEndpoint: "http://127.0.0.1:47831",
      localDashboardEndpoint: "http://127.0.0.1:47831",
      publicDashboardEndpoint: "https://switcher.example.test",
      mcpEndpoint: "http://127.0.0.1:47832/mcp/operations",
      accessUrl: "https://switcher.example.test/",
      logDirectory: "/tmp/logs",
    };

    writeServiceAccess(path, record);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readServiceAccess(path)).toEqual(record);
    removeServiceAccess(path, process.pid + 1);
    expect(readServiceAccess(path)).toEqual(record);
    removeServiceAccess(path);
    expect(readServiceAccess(path)).toBeNull();
  });

  const legacy = {
    pid: 1,
    startedAt: "2026-08-29T12:00:00.000Z",
    version: "1.2.3",
    dashboardEndpoint: "http://192.168.1.20:47831",
    mcpEndpoint: null,
    accessUrl: "http://192.168.1.20:47831/?session=session-a#token=secret",
    logDirectory: "/tmp/logs",
  };

  it("keeps old access records readable and prefers the explicit public endpoint", () => {
    const directory = mkdtempSync(join(tmpdir(), "worktree-control-access-"));
    directories.push(directory);
    const path = join(directory, "access.json");
    writeServiceAccess(path, legacy);
    expect(readServiceAccess(path)).toEqual(legacy);
    expect(publicDashboardEndpoint(legacy)).toBe("http://192.168.1.20:47831");
    expect(publicDashboardEndpoint({ ...legacy, publicDashboardEndpoint: "https://switcher.example.test" })).toBe("https://switcher.example.test");
  });

  it("offers the bare sign-in page of a supported mode and nothing for any other record", () => {
    for (const authenticationMode of ["open", "token", "better-auth"]) {
      expect(serviceSignInUrl({ ...legacy, authenticationMode })).toBe("http://192.168.1.20:47831/");
      // Whatever else a recorded endpoint carries, only its origin is used.
      expect(serviceSignInUrl({ ...legacy, authenticationMode, publicDashboardEndpoint: "https://switcher.example.test/?session=s#token=secret" }))
        .toBe("https://switcher.example.test/");
    }
    for (const authenticationMode of [undefined, "legacy", "future", ""]) expect(serviceSignInUrl({ ...legacy, authenticationMode })).toBeNull();
  });
});
