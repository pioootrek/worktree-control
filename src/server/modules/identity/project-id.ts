/**
 * The project ID grammar of the authorization contract (`ID_PATTERN` in
 * `src/shared/contracts/operations.ts`), which the owner decided on
 * 2026-11-17 Knowledge project IDs must follow. Every path that creates a
 * Knowledge project checks the exact ID it would store against it: the
 * generated ID of `IdentityService.createKnowledgeProject` and the explicit
 * target ID of the Hub import, which is tested raw, before any trimming,
 * hashing or lookup. A non-conforming ID is refused, never renamed.
 *
 * Existing rows are not read or changed here: a stored project whose ID is
 * outside the grammar keeps working where it did, and `upgrade inspect`
 * reports it. The project transfer import (D3-10) is a separate step.
 *
 * The pattern is declared here, not imported: `unmounted.test.ts` refuses
 * imports of the unmounted operations contract outside its approved
 * importers. `project-id.test.ts` keeps it equal to the contract's pattern by
 * reading the contract's source.
 */
export const KNOWLEDGE_PROJECT_ID_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

/** Whether `value` is, exactly as given, a project ID the contract accepts. */
export function isKnowledgeProjectId(value: unknown): value is string {
  return typeof value === "string" && KNOWLEDGE_PROJECT_ID_GRAMMAR.test(value);
}
