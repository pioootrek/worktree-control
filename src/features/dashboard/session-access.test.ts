import { describe, expect, it } from "vitest";

import { FULL_ACCESS, UNKNOWN_ACCESS } from "@/features/configuration/configuration-model";
import type { ProjectId, SessionDescription } from "@/features/projects/project-reads-client";
import { actingAccount, holderRights, sessionAccess, type InstallationPermission, type ProjectPermission } from "./session-access";

const PARENTS = new Map([["web", "p-web"], ["api", "p-api"], ["solo", null]] as Array<[string, ProjectId | null]>);

// The project permissions of contract v1's roles.
const READER: ProjectPermission[] = ["project:read", "logs:read", "storage:read", "config:read", "tests:read", "knowledge:read", "attachments:read"];
const OPERATOR: ProjectPermission[] = [...READER, "claims:manage", "runtime:control", "tests:run", "profiles:select", "knowledge:write", "attachments:write"];
const MAINTAINER: ProjectPermission[] = [...OPERATOR, "config:write", "storage:manage", "roles:manage", "project:manage", "runtime:administer"];
const SECRETS: ProjectPermission[] = ["secrets:read", "secrets:write"];
const ADMIN: InstallationPermission[] = ["accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "diagnostics:read"];

function described(projects: Record<string, ProjectPermission[]>, extra: Partial<SessionDescription> = {}): SessionDescription {
  return {
    actor: { kind: "human", accountId: null }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
    projects: Object.entries(projects).map(([projectId, permissions]) => ({ projectId, permissions })), projectsTruncated: false,
    freshLogin: { state: "satisfied", validUntil: null }, ...extra,
  } as unknown as SessionDescription;
}

describe("sessionAccess", () => {
  it("knows nothing before the session is described, and full authority may do everything", () => {
    const unknown = sessionAccess(null, PARENTS);
    expect([unknown.installation("capacity:read"), unknown.project("web", "project:read"), unknown.any("tests:read")]).toEqual(["unknown", "unknown", "unknown"]);
    expect(unknown.configuration("web")).toBe(UNKNOWN_ACCESS);

    const full = sessionAccess(described({}, { fullAuthority: true }), PARENTS);
    expect([full.installation("capacity:write"), full.any("tests:read"), full.project("solo", "runtime:administer"), full.project("gone", "project:read")])
      .toEqual(["allowed", "allowed", "allowed", "allowed"]);
    expect([full.configuration("solo"), full.configuration("gone")]).toEqual([FULL_ACCESS, FULL_ACCESS]);
  });

  it.each([
    ["reader", READER, { "tests:read": "allowed", "tests:run": "denied", "claims:manage": "denied", "runtime:control": "denied", "runtime:administer": "denied", "storage:manage": "denied" }],
    ["operator", OPERATOR, { "tests:read": "allowed", "tests:run": "allowed", "claims:manage": "allowed", "runtime:control": "allowed", "runtime:administer": "denied", "storage:manage": "denied" }],
    ["maintainer", MAINTAINER, { "tests:read": "allowed", "tests:run": "allowed", "claims:manage": "allowed", "runtime:control": "allowed", "runtime:administer": "allowed", "storage:manage": "allowed" }],
    ["secrets", SECRETS, { "tests:read": "denied", "tests:run": "denied", "claims:manage": "denied", "runtime:control": "denied", "runtime:administer": "denied", "storage:manage": "denied" }],
  ] as const)("gives the %s role its own project alone", (_role, permissions, expected) => {
    const access = sessionAccess(described({ "p-web": [...permissions] }), PARENTS);
    for (const [permission, hint] of Object.entries(expected) as Array<[ProjectPermission, string]>) {
      expect([permission, access.project("web", permission)]).toEqual([permission, hint]);
      expect(access.any(permission)).toBe(hint);
      expect([access.project("api", permission), access.project("solo", permission)]).toEqual(["denied", "denied"]);
    }
    expect(access.installation("capacity:read")).toBe("denied");
  });

  it("separates the configuration's structure from its values", () => {
    expect(sessionAccess(described({ "p-web": SECRETS }), PARENTS).configuration("web")).toMatchObject({ read: "denied", valuesRead: "allowed" });
    expect(sessionAccess(described({ "p-web": MAINTAINER }), PARENTS).configuration("web")).toMatchObject({ read: "allowed", write: "allowed", valuesRead: "denied" });
  });

  it("gives an administrator the installation, and no registration of no project", () => {
    const access = sessionAccess(described({ "p-web": MAINTAINER, "p-api": MAINTAINER }, { installationPermissions: ADMIN }), PARENTS);
    expect([access.installation("capacity:read"), access.installation("diagnostics:read"), access.installation("backups:manage")]).toEqual(["allowed", "allowed", "denied"]);
    expect([access.project("api", "project:manage"), access.project("solo", "project:manage")]).toEqual(["allowed", "denied"]);
  });

  it("leaves a project beyond a truncated description, and a registration not listed, to the controller", () => {
    const access = sessionAccess(described({ "p-web": READER }, { projectsTruncated: true }), PARENTS);
    expect([access.project("web", "tests:run"), access.project("api", "tests:run"), access.project("solo", "tests:run")]).toEqual(["denied", "unknown", "denied"]);
    expect([access.any("tests:run"), access.any("tests:read")]).toEqual(["unknown", "allowed"]);
    expect(access.configuration("api")).toBe(UNKNOWN_ACCESS);
    // The same for a project named without a registration, which needs every permission asked for.
    expect([access.onProject("p-web", "tests:read", "logs:read"), access.onProject("p-web", "tests:read", "tests:run"), access.onProject("p-api", "tests:read")]).toEqual(["allowed", "denied", "unknown"]);
    const complete = sessionAccess(described({ "p-web": READER }), PARENTS);
    expect([complete.project("gone", "tests:read"), complete.configuration("gone"), complete.onProject("p-api", "tests:read")]).toEqual(["unknown", UNKNOWN_ACCESS, "denied"]);
  });
});

describe("holderRights", () => {
  it("changes only with what names a holder", () => {
    const operator = holderRights(described({ "p-web": OPERATOR, "p-api": READER }));
    expect(holderRights(described({ "p-api": READER, "p-web": MAINTAINER }))).toBe(operator);
    expect(holderRights(described({ "p-web": OPERATOR, "p-api": OPERATOR }))).not.toBe(operator);
    expect(holderRights(described({ "p-web": READER, "p-api": READER }))).not.toBe(operator);
    const installation = holderRights(described({}, { installationPermissions: ["capacity:read"] }));
    expect(installation).not.toBe(holderRights(described({})));
    expect(holderRights(described({ "p-web": OPERATOR }, { fullAuthority: true }))).toBe(installation);
    expect(holderRights(null)).not.toBe(holderRights(described({})));
  });
});

describe("actingAccount", () => {
  const installation = { kind: "installation", accountId: null } as const;

  it("is the described account, and none in the modes without accounts, whatever the authority", () => {
    expect(actingAccount(described({}, { actor: { kind: "human", accountId: "ada" as never } }), "ada")).toBe("ada");
    for (const mode of ["token", "open"] as const) {
      const access = sessionAccess(described({}, { actor: installation, mode, fullAuthority: true }), PARENTS);
      // Full authority holds the permission for roles, but there is nobody to give one to.
      expect([access.any("roles:manage"), access.accountId, access.limited]).toEqual(["allowed", null, false]);
    }
  });

  it("is the account the sign-in proved until the first description", () => {
    expect([sessionAccess(null, PARENTS, "ada").accountId, sessionAccess(null, PARENTS).accountId]).toEqual(["ada", null]);
    expect(sessionAccess(described({}), PARENTS).limited).toBe(true);
  });
});
