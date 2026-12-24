"use client";

import { CopyButton } from "@/components/copy-button";
import { Value } from "@/components/value";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeRecordKind } from "@/shared/contracts/knowledge";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";

/** The ID and the link of a record, both to copy. A reply is reached through its discussion, `threadId`. */
export function RecordReference({ projectId, kind, id, threadId }: { projectId: string; kind: KnowledgeRecordKind; id: string; threadId?: string }) {
  const { t } = useI18n();
  const link = new URL(knowledgeSourceHref(projectId, { kind, id, revision: 1 }, threadId), window.location.href).href;
  return <span className="inline-flex max-w-full min-w-0 items-center gap-x-3 text-xs text-muted-foreground">
    <Value kind="id" value={id} hideLabel className="max-w-56" />
    <span className="inline-flex shrink-0 items-center gap-0.5">{t("knowledge.link")}<CopyButton value={link} label={t("knowledge.copyLink")} /></span>
  </span>;
}
