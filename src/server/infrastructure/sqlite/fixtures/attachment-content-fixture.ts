import { randomUUID } from "node:crypto";

import { DEFAULT_ATTACHMENT_LIMITS, runKnowledgeAttachment } from "@/server/modules/knowledge";
import { parseKnowledgeAttachment } from "@/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment, KnowledgeAttachmentRecordKind } from "@/shared/contracts/knowledge-attachments";
import type { SqliteStateStore } from "../sqlite-state-store";
import type { ContentAuthor } from "./knowledge-content-fixture";

export interface AttachmentUpload {
  projectId: string;
  recordKind: KnowledgeAttachmentRecordKind;
  recordId: string;
  filename: string;
  mediaType: string;
  data: Uint8Array;
}

/**
 * Test-only: the store-level side of `knowledge.create_attachment` (D3-2c)
 * for an author the operations runner has already admitted, as
 * `knowledgeContent` is for the content operations. It parses the input with
 * the operation's own contract and runs `runKnowledgeAttachment` over the
 * real store and object directory with the default limits, so the upload
 * publishes the content-addressed object and writes its metadata row through
 * the production path. The scope lends the wall clock, `randomUUID`, a
 * recheck that admits and no retained retry. Authorization, retention,
 * replay and notifications are the runner's and are not exercised here. The
 * upload must declare its commit point exactly once.
 */
export function createAttachment(store: SqliteStateStore, objectDirectory: string, author: ContentAuthor, input: AttachmentUpload): KnowledgeAttachment {
  const request = parseKnowledgeAttachment("create_attachment", {
    projectId: input.projectId, recordKind: input.recordKind, recordId: input.recordId, filename: input.filename,
    mediaType: input.mediaType, dataBase64: Buffer.from(input.data).toString("base64"),
  });
  let declared = 0;
  const result = runKnowledgeAttachment(store, objectDirectory, DEFAULT_ATTACHMENT_LIMITS, request, {
    now: new Date().toISOString(), id: randomUUID,
    actor: { principalId: author.principalId, authenticationMethod: author.authenticationMethod },
    commit(): void { declared += 1; },
    recheck(): void { /* the runner's admission of the author holds */ },
    retry(): null { return null; },
  }) as { value: KnowledgeAttachment };
  if (declared !== 1) throw new TypeError("A Knowledge attachment upload must declare its commit point exactly once.");
  return result.value;
}
