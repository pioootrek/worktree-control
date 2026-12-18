import { describe, expect, it } from "vitest";
import { ProviderAdminApplication } from "./provider-admin-application";

/** Records every dependency the application reaches, so a refusal proves it never admitted, read or wrote. */
function application() {
  const calls: string[] = [];
  const record = <T>(name: string, value: T) => { calls.push(name); return value; };
  const app = new ProviderAdminApplication({
    admission: { run: <T>(operation: () => T) => { calls.push("admission.run"); return Promise.resolve().then(operation); } } as never,
    authentication: { status: () => record("authentication.status", { activeMode: "token", configuredMode: "token", restartRequired: false }) } as never,
    configuration: { read: () => record("configuration.read", null), configure: () => { calls.push("configuration.configure"); } },
    identity: { principal: () => record("identity.principal", null), hasProviderData: () => record("identity.hasProviderData", false) },
    runtime: {
      state: () => record("runtime.state", "not_loaded" as const),
      configurationRestartRequired: () => record("runtime.configurationRestartRequired", false),
      get: () => { calls.push("runtime.get"); return Promise.reject(new Error("must not load the provider")); },
    },
    maintenance: () => record("maintenance", false), actor: "local-cli",
  });
  return { app, calls };
}

const knowledgeScope = { kind: "knowledge-project", id: "k" }, runtimeScope = { kind: "runtime-project", id: "p" };
/** The former bodies of dispositions 11.29 to 11.34, each with input its retired action accepted. */
const retired = [
  { action: "knowledge-access-list", input: { principalId: "p", limit: 20 } },
  { action: "knowledge-access-set", input: { principalId: "p", scope: knowledgeScope, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 } },
  { action: "knowledge-access-revoke", input: { principalId: "p", scope: knowledgeScope, expectedRevision: 1 } },
  { action: "runtime-access-list", input: { principalId: "p", limit: 20 } },
  { action: "runtime-access-set", input: { principalId: "p", scope: runtimeScope, role: "reader", permissions: ["projects:read"], expectedRevision: 0 } },
  { action: "runtime-access-revoke", input: { principalId: "p", scope: runtimeScope, expectedRevision: 1 } },
];
/** No alias reaches the role operations through provider administration. */
const aliases = ["role-list", "role-grant", "role-revoke", "role.grant", "knowledge-access", "runtime-access",
  "knowledge_access_set", "runtimeAccessSet", "knowledge-access set", "access-set", "membership-set"];

describe("provider administration without access administration (D3-1b)", () => {
  it.each(retired)("refuses the retired $action body as invalid input before admission or any write", async body => {
    const { app, calls } = application();
    await expect(app.execute({ command: "auth-provider", ...body })).rejects.toMatchObject({ name: "ProviderAdminError", code: "invalid_input" });
    expect(calls).toEqual([]);
  });

  it.each(aliases)("has no alias %s for a role operation", async action => {
    const { app, calls } = application();
    for (const input of [undefined, retired[1].input, retired[4].input, { principalId: "p", accountId: "p", projectId: "p", role: "reader" }]) {
      await expect(app.execute({ command: "auth-provider", action, ...(input ? { input } : {}) })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(calls).toEqual([]);
  });

  it("still serves status, the positive control for the same composition", async () => {
    const { app, calls } = application();
    await expect(app.execute({ command: "auth-provider", action: "status" })).resolves.toMatchObject({ configuration: "missing", maintenance: "not_loaded" });
    expect(calls).toContain("admission.run");
    expect(calls).not.toContain("configuration.configure");
    expect(calls).not.toContain("runtime.get");
  });
});
