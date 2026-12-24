import type { Translate } from "@/i18n/messages";
import type { KnowledgeSource } from "@/shared/contracts/knowledge-memory";

/** One source in one line, as the comparisons and the reader write it. */
export function sourceText(source: KnowledgeSource, t: Translate): string {
  if (source.kind === "external") return `${source.label} · ${source.url}`;
  if (source.kind === "repository") return `${source.sourceId} · ${source.repository} · ${source.commit}:${source.path}`;
  return `${t(`knowledge.source.${source.kind}`)} · ${source.id} · r${source.revision}`;
}
