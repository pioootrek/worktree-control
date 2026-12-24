"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeTask, KnowledgeThread } from "@/shared/contracts/knowledge";
import type { KnowledgeCredential } from "./knowledge-client";
import { credentialKey } from "./knowledge-hints";
import { KnowledgeRelations } from "./knowledge-relations";
import { RecordAttachments } from "./record-attachments";
import { recordDate } from "./record-date";
import { RecordReference } from "./record-reference";
import { TaskContext } from "./task-context";
import { TaskCurrentState } from "./task-current-state";
import { TaskStatus } from "./task-status";
import { ThreadReplies } from "./thread-replies";
import type { KnowledgeTab, useKnowledge } from "./use-knowledge";

type ReaderProps = {
  token: KnowledgeCredential; model: ReturnType<typeof useKnowledge>; exportable: boolean;
  onReplyPage: (offset: number) => void; onNavigate: (tab: KnowledgeTab, id: string, replyId?: string) => void;
};

/** An open task or discussion: what it is, what can be handed on, then its text and everything tied to it. */
export function RecordReader({ record, ...props }: ReaderProps & { record: KnowledgeTask | KnowledgeThread }) {
  return <article className="mx-auto max-w-3xl space-y-5 px-4 py-5 sm:px-6">
    {"description" in record ? <Task task={record} {...props} /> : <Thread thread={record} {...props} />}
  </article>;
}

function Heading({ title, children }: { title: string; children: ReactNode }) {
  return <>
    <h3 tabIndex={-1} className="text-xl leading-tight font-semibold tracking-tight break-words">{title}</h3>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">{children}</div>
  </>;
}

function Text({ children }: { children: string }) {
  return <p className="text-base leading-7 whitespace-pre-wrap break-words">{children}</p>;
}

function Task({ task, token, model, exportable, onNavigate }: ReaderProps & { task: KnowledgeTask }) {
  const { t, locale } = useI18n();
  const { selection: { projectId }, refreshVersion, relations, relationOffset, setRelationOffset } = model;
  const updated = recordDate(task.updatedAt, locale);
  const scope = `${credentialKey(token)}:${projectId}:${task.id}`;
  const historyId = `task-history-${task.id}`;
  const showHistory = () => {
    const heading = document.getElementById(historyId);
    heading?.focus();
    heading?.scrollIntoView({ block: "start" });
  };
  return <>
    <div className="space-y-2">
      <TaskStatus status={task.status} priority={task.priority} />
      <Heading title={task.title}>
        <span>{t("knowledge.attribution", { author: task.createdBy, revision: task.revision })}</span>
        {updated && <span>{t("knowledge.updatedAt", { date: updated })}</span>}
        <RecordReference projectId={projectId} kind="task" id={task.id} />
      </Heading>
    </div>
    <TaskContext key={`context:${scope}`} token={token} projectId={projectId} taskId={task.id} exportable={exportable} changeVersion={task.revision + refreshVersion} />
    <TaskCurrentState key={`state:${scope}`} token={token} projectId={projectId} taskId={task.id} changeVersion={task.revision + refreshVersion} onShowHistory={showHistory} />
    <section className="space-y-2 border-t pt-4">
      <h4 id={historyId} tabIndex={-1} className="scroll-mt-24 text-sm font-medium outline-offset-2">{t("taskState.historyHeading")}</h4>
      <Text>{task.description}</Text>
    </section>
    <RecordAttachments token={token} projectId={projectId} recordId={task.id} recordKind="task" changeVersion={refreshVersion} />
    <KnowledgeRelations projectId={projectId} recordKind="task" recordId={task.id} page={relations} offset={relationOffset} onPage={setRelationOffset} onNavigate={onNavigate} />
  </>;
}

function Thread({ thread, token, model, onReplyPage, onNavigate }: ReaderProps & { thread: KnowledgeThread }) {
  const { t, locale } = useI18n();
  const { selection: { projectId, replyId }, refreshVersion, relations, relationOffset, setRelationOffset, replies, replyOffset } = model;
  const imported = thread.presentation?.imported;
  const updated = recordDate(thread.updatedAt, locale);
  const text = imported ? thread.presentation?.preview : thread.body;
  return <>
    <div className="space-y-2">
      <Heading title={thread.presentation?.displayTitle ?? thread.title}>
        <span>{imported ? t("knowledge.importedDiscussion") : t("knowledge.attribution", { author: thread.createdBy, revision: thread.revision })}</span>
        {!imported && updated && <span>{t("knowledge.updatedAt", { date: updated })}</span>}
        <RecordReference projectId={projectId} kind="thread" id={thread.id} />
      </Heading>
    </div>
    {text && <Text>{text}</Text>}
    <ThreadReplies projectId={projectId} threadId={thread.id} page={replies} offset={replyOffset} cited={replyId} onPage={onReplyPage} />
    <KnowledgeRelations projectId={projectId} recordKind="thread" recordId={thread.id} page={relations} offset={relationOffset} onPage={setRelationOffset} onNavigate={onNavigate} />
    <details className="border-t pt-4 text-sm">
      <summary className="w-fit cursor-pointer font-medium">{t("knowledgeLayout.moreDetails")}</summary>
      <div className="space-y-3 pt-3">
        {imported && <div className="space-y-2 text-muted-foreground">
          <p>{t("knowledge.attribution", { author: thread.createdBy, revision: thread.revision })}</p>
          <p className="break-words">{t("knowledge.originalDiscussionTitle")}: {thread.title}</p>
          <p className="break-all">{t("knowledge.originalDiscussionBody")}: {thread.body}</p>
        </div>}
        <RecordAttachments token={token} projectId={projectId} recordId={thread.id} recordKind="thread" changeVersion={refreshVersion} />
      </div>
    </details>
  </>;
}
