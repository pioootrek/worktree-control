import type { DatabaseAdmission } from "@/server/database-admission";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { HumanAccountError } from "@/server/infrastructure/sqlite/fixtures/human-account-queries";
import { humanKnowledgeRevokeSchema, humanKnowledgeSetSchema, humanMembershipPageSchema } from "@/server/infrastructure/sqlite/fixtures/human-memberships";
import { runtimeMembershipPageSchema, runtimeMembershipRevokeSchema, runtimeMembershipSetSchema } from "@/shared/contracts/runtime-memberships";
import { humanAccounts, runtimeMemberships } from "../../../tests/support/stored-state";

/**
 * Test-only access to the legacy human Knowledge memberships and human
 * runtime memberships, the authority of families that have not moved to
 * project roles yet (deferred). Their only production writers, the provider
 * `knowledge-access` and `runtime-access` list/set/revoke actions and the
 * local-operator facades behind them, are retired (D3-1b, dispositions 11.29
 * to 11.34); project roles are administered only by `role.list`,
 * `role.grant` and `role.revoke`.
 *
 * Each call does what the retired action did, minus the provider command
 * surface: the same strict contract schema (a refusal is
 * `HumanAccountError("invalid_input")`, as the facade answered), then the
 * fixture class's compare-and-set writer or page reader inside one admitted
 * phase of `admission`, which is the store owner's admission (the retired
 * action ran in the same `admission.run` phase). Nothing here inserts a row
 * directly or grants anything implicitly, and every authority recheck of the
 * consumers under test stays in the product code. Callers outside a running
 * controller must hold the controller lock (see `cliFixture().offline`).
 */
export function legacyMemberships(store: SqliteStateStore, options: { admission?: DatabaseAdmission; actor?: "local-cli" | "local-admin"; now?: () => string } = {}) {
  const admission = options.admission ?? store.admission, actor = options.actor ?? "local-admin";
  const now = options.now ?? (() => new Date().toISOString());
  const parse = <T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } }, input: unknown): T => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new HumanAccountError("invalid_input");
    return parsed.data;
  };
  return {
    knowledge: {
      list: (input: unknown) => admission.run(() => humanAccounts(store).listHumanMemberships(parse(humanMembershipPageSchema, input))),
      set: (input: unknown) => admission.run(() => humanAccounts(store).saveHumanMembership(parse(humanKnowledgeSetSchema, input), actor, now())),
      revoke: (input: unknown) => admission.run(() => humanAccounts(store).saveHumanMembership(parse(humanKnowledgeRevokeSchema, input), actor, now())),
    },
    runtime: {
      list: (input: unknown) => admission.run(() => runtimeMemberships(store).listRuntimeMemberships(parse(runtimeMembershipPageSchema, input))),
      set: (input: unknown) => admission.run(() => runtimeMemberships(store).saveRuntimeMembership(parse(runtimeMembershipSetSchema, input), actor, now())),
      revoke: (input: unknown) => admission.run(() => runtimeMemberships(store).saveRuntimeMembership(parse(runtimeMembershipRevokeSchema, input), actor, now())),
    },
  };
}
export type LegacyMemberships = ReturnType<typeof legacyMemberships>;

/**
 * The retired provider access actions as argv (after `provider`) and as
 * admin-socket actions. Each must be refused as `invalid_input` before
 * admission, stdin or any write, with no alias to a role operation.
 */
export const RETIRED_ACCESS_ACTIONS = Object.freeze([
  "knowledge-access-list", "knowledge-access-set", "knowledge-access-revoke",
  "runtime-access-list", "runtime-access-set", "runtime-access-revoke",
] as const);
export function retiredAccessArgv(input: (body: unknown) => string[], principalId: string, knowledgeId: string, runtimeId: string): string[][] {
  const knowledge = { principalId, scope: { kind: "knowledge-project", id: knowledgeId } };
  const runtime = { principalId, scope: { kind: "runtime-project", id: runtimeId } };
  return [
    ["knowledge-access", "list", "--principal-id", principalId],
    ["knowledge-access", "set", ...input({ ...knowledge, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 })],
    ["knowledge-access", "revoke", ...input({ ...knowledge, expectedRevision: 1 })],
    ["runtime-access", "list", "--principal-id", principalId],
    ["runtime-access", "set", ...input({ ...runtime, role: "reader", permissions: ["projects:read"], expectedRevision: 0 })],
    ["runtime-access", "revoke", ...input({ ...runtime, expectedRevision: 1 })],
  ];
}
