import { translate, type TranslationKey } from "../../src/i18n/messages";
import { dashboardFixture, isClaimOperation, isRuntimeMutation, type FixtureOperationCall } from "./dashboard-fixture";

export const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
/** The dialog's idempotency key: 24 random bytes in hex. */
export const KEY = /^[0-9a-f]{48}$/;

/** The claim and runtime mutations the dashboard sent (D3-4/D3-5), with the body each carried. */
export const lifecycleCalls = (operations: FixtureOperationCall[]) =>
  operations.filter(call => isClaimOperation(call.operation) || isRuntimeMutation(call.operation)).map(call => [call.operation, call.body]);
/** Real time for whatever the page would still send on its own. */
export const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));

export const refusal = (category: string, status: number, reason: string, retry = "none") => ({ status, json: { error: { category, status, reason, retry, effect: null } } });
export const extraSnapshot = (base: ReturnType<typeof dashboardFixture>, id: string, name: string, port: number) => {
  const snapshot = structuredClone(base.projects[0]);
  snapshot.project.id = id;
  snapshot.project.name = name;
  snapshot.project.port = port;
  snapshot.project.repositoryPath = `/fixture/${id}`;
  return snapshot;
};
