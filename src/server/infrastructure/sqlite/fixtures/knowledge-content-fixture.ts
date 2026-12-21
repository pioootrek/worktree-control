import { randomUUID } from "node:crypto";

import { runKnowledgeContent, type KnowledgeThread } from "@/server/modules/knowledge";
import { isKnowledgeContentWrite, parseKnowledgeContent, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import type { KnowledgeProvenanceMethod } from "@/shared/contracts/operator-provenance";
import { ownedFixtureDatabase } from "../../../unmanaged-sqlite-fixture";
import type { SqliteStateStore } from "../sqlite-state-store";

/** The trusted author the operations runner hands a write: recorded as creator, approver and history provenance. */
export interface ContentAuthor { principalId: string; authenticationMethod: KnowledgeProvenanceMethod }

export interface KnowledgeContentFixtureOptions {
  /** The default author of every write. */
  author: ContentAuthor;
  /** The phase clock, read once per call (default: the wall clock). */
  clock?: () => string;
  /** New record IDs (default: `randomUUID`). */
  id?: () => string;
}

/**
 * Test-only: the store-level side of the Knowledge content operations (D3-2b)
 * for the SQLite suites. Each call parses the raw input with the operation's
 * own contract (`parseKnowledgeContent`, so a legacy `idempotencyKey` or any
 * other unknown field is refused as the runner's `invalid_input`) and runs
 * `runKnowledgeContent` over the real store with a scope of the given clock,
 * IDs and author. It is not the runner: authorization, `same_project`
 * masking, human-only approval, the archived-project refusal before the
 * domain, retention, replay by key and change notifications are the
 * operations runner's and are covered by the `modules/operations`
 * Knowledge suites. A write must declare its commit point exactly once;
 * `commits()` counts the writes that did, so a suite can show that a refusal
 * never reached it.
 *
 * `thread` is the store write of the mounted `knowledge.create_thread`
 * (`knowledgeThreadWriter().createThread`) after the operation's active
 * project check; its parse and author verification are the operation's.
 */
export function knowledgeContent(store: SqliteStateStore, options: KnowledgeContentFixtureOptions) {
  const clock = options.clock ?? (() => new Date().toISOString());
  const id = options.id ?? randomUUID;
  let committed = 0;

  const run = <T = unknown>(name: KnowledgeContentName, raw: Record<string, unknown>, author: ContentAuthor = options.author): T => {
    const request = parseKnowledgeContent(name, raw);
    if (!isKnowledgeContentWrite(name)) {
      return runKnowledgeContent(store, request, Object.freeze({
        now: clock(),
        id(): string { throw new TypeError("A Knowledge read creates no record."); },
        commit(): void { throw new TypeError("A Knowledge read never commits."); },
      })) as T;
    }
    let declared = false;
    const result = runKnowledgeContent(store, request, {
      now: clock(), id, actor: { principalId: author.principalId, authenticationMethod: author.authenticationMethod },
      commit(): void {
        if (declared) throw new TypeError("A Knowledge write declared its commit point twice.");
        declared = true;
        committed += 1;
      },
    });
    if (!declared) throw new TypeError("A Knowledge write returned without declaring its commit point.");
    return result as T;
  };

  const thread = (input: { projectId: string; title: string; body: string }, author: ContentAuthor = options.author): KnowledgeThread => {
    const writer = store.knowledgeThreadWriter();
    // The operation refuses an archived project as conflict/project_archived before any write.
    if (writer.projectStatus(input.projectId) !== "active") throw new Error("project_archived");
    const now = new Date(clock()).toISOString();
    const created: KnowledgeThread = { id: id(), projectId: input.projectId, title: input.title.trim(), body: input.body.trim(), revision: 1,
      createdBy: author.principalId, createdAt: now, updatedAt: now };
    writer.createThread(created, { principalId: author.principalId, authenticationMethod: author.authenticationMethod });
    return created;
  };

  return { run, thread, commits: () => committed };
}

/** Rows of `knowledge_idempotency`: released builds wrote them; the operations path never reads or writes one. */
export function legacyIdempotencyRows(store: SqliteStateStore): Array<{ principal_id: string; project_id: string; operation: string; idempotency_key: string }> {
  const database = ownedFixtureDatabase(store);
  try {
    return database.prepare("SELECT principal_id, project_id, operation, idempotency_key FROM knowledge_idempotency ORDER BY rowid").all() as never;
  } finally { database.close(); }
}
