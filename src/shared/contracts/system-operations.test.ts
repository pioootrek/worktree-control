import { describe, expect, it } from "vitest";
import { DEFAULT_GODOT_WEB_CONFIG } from "./godot-web";
import {
  STORAGE_READ_MAX_PATHS, SYSTEM_INVALID_INPUT, isSystemOperationId, parseSystemInput, systemMutationIds, systemOperationIds, systemQueryIds,
  type SystemOperationId,
} from "./system-operations";

const registrationId = "reg-1";
const worktreePath = "/repo/main";
const minimal = {
  "storage.read": { registrationId },
  "storage.refresh": { registrationId, worktreePath },
  "storage.cache_delete": { registrationId, worktreePath, cache: "next" },
  "capacity.read": {},
  "capacity.detail_read": {},
  "capacity.set": { enabled: true, limit: 2 },
  "runtime_logs.read": { registrationId },
  "diagnostics.mcp": {},
  "directory.browse": {},
  "godot_web.configure": { registrationId, config: null },
  "godot_web.status": { registrationId },
  "godot_web.rebuild": { registrationId },
} satisfies Record<SystemOperationId, unknown>;

function refused(id: SystemOperationId, raw: unknown, label = JSON.stringify(raw)) {
  expect(() => parseSystemInput(id, raw), `${id} ${label}`).toThrowError(new RegExp(`^${SYSTEM_INVALID_INPUT}$`));
}

describe("system operation inputs", () => {
  it("lists twelve operations with their writes and queries", () => {
    expect(systemOperationIds).toStrictEqual(Object.keys(minimal));
    expect(systemMutationIds).toStrictEqual(["storage.refresh", "storage.cache_delete", "capacity.set", "godot_web.configure", "godot_web.rebuild"]);
    expect(systemQueryIds).toStrictEqual(["runtime_logs.read", "diagnostics.mcp", "directory.browse"]);
    expect(isSystemOperationId("events.subscribe")).toBe(false);
    expect(isSystemOperationId("toString")).toBe(false);
  });

  it("accepts every minimal input and refuses unknown, legacy and identity fields", () => {
    for (const id of systemOperationIds) {
      const input = minimal[id];
      expect(() => parseSystemInput(id, input), id).not.toThrow();
      for (const extra of [
        { projectId: "11111111-1111-4111-8111-111111111111" }, { idempotencyKey: "k" }, { owner: "agent:mcp:x" },
        { sessionId: "s" }, { claimId: "c" }, { token: "t" }, { force: true },
      ]) refused(id, { ...input, ...extra });
      refused(id, null);
      refused(id, []);
    }
    refused("nope" as SystemOperationId, {});
  });

  it("applies defaults", () => {
    expect(parseSystemInput("runtime_logs.read", { registrationId })).toStrictEqual({ registrationId, limit: 40 });
    expect(parseSystemInput("godot_web.configure", { registrationId, config: { exporter: { kind: "preset", preset: "Web" } } }))
      .toStrictEqual({ registrationId, config: DEFAULT_GODOT_WEB_CONFIG });
  });

  it("bounds paths, limits and the cache kind", () => {
    const paths = Array.from({ length: STORAGE_READ_MAX_PATHS }, (_, index) => `/repo/w${index}`);
    expect(parseSystemInput("storage.read", { registrationId, worktreePaths: paths }).worktreePaths).toHaveLength(STORAGE_READ_MAX_PATHS);
    for (const worktreePaths of [[], [...paths, "/repo/more"], ["/a", "/a"], ["relative"]]) refused("storage.read", { registrationId, worktreePaths });
    for (const path of ["relative", "/repo\n", ""]) {
      refused("storage.refresh", { registrationId, worktreePath: path });
      refused("storage.cache_delete", { registrationId, worktreePath: path, cache: "next" });
    }
    for (const cache of ["node_modules", ".next", "", undefined]) refused("storage.cache_delete", { registrationId, worktreePath, cache });
    for (const limit of [0, 65, 1.5, "2"]) refused("capacity.set", { enabled: true, limit });
    for (const limit of [0, 401]) refused("runtime_logs.read", { registrationId, limit });
    for (const input of [{ path: "relative" }, { path: "/a\u0000" }, { files: "all" }]) refused("directory.browse", input);
    refused("godot_web.configure", { registrationId });
    refused("godot_web.configure", { registrationId, config: { exporter: { kind: "command", command: ["../x"], outputDirectory: "out" } } });
  });

  it("never reports the input", () => {
    const secret = "do-not-echo";
    refused("capacity.read", { get token() { throw new Error(secret); } }, "getter");
    refused("capacity.read", { [secret]: secret });
  });
});
