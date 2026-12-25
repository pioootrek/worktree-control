"use client";

import { KeyRound, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { useCommands, ViewSearch, type Command } from "@/features/commands";
import { offered } from "@/features/configuration/configuration-model";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useChangeRevision } from "@/features/events/live-changes";
import { useLeave } from "@/features/navigation/unsaved-changes";
import type { Hint } from "@/features/projects/project-management-model";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { VAULT_MAX_ENTRIES } from "@/shared/contracts/vault-operations";
import type { VaultEntryDto } from "@/shared/contracts/vault-results";
import { EntryCompare } from "./entry-compare";
import { EntryDetail, type ReadEntry } from "./entry-detail";
import { EntryEditor, type EditedEntry } from "./entry-editor";
import { EntryList } from "./entry-list";
import { KeyRecovery, SettingName } from "./key-recovery";
import { useVaultList } from "./use-vault-list";
import { useVaultSession, VaultFailure, type VaultSession } from "./use-vault-session";
import { VaultHistory } from "./vault-history";
import { searchEntries } from "./vault-model";

export interface VaultRegistration {
  id: string;
  mappingVersion: number | null;
  archived: boolean;
  access: { read: Hint; write: Hint; audit: Hint };
}

/**
 * The DEV Vault of one registration, or `children` in its place while none is chosen, and the recovery of the
 * installation's key for whoever may do it. Values are read only on the user's request and stay in component state.
 */
export function VaultView({ credential, coordination, onSessionLost, registration, recovery, notify, children }: {
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  registration: VaultRegistration | null;
  /** Null without `vault:recover`. */
  recovery: { onReauthenticate: (() => void) | null } | null;
  notify: (message: string) => void;
  children?: ReactNode;
}) {
  const session = useVaultSession({ credential, tab: coordination, onSessionLost });
  const [unreadable, setUnreadable] = useState(false);
  const [recovered, setRecovered] = useState(0);
  return (
    <div className="grid min-w-0 gap-8" data-vault-view>
      {registration ? <RegistrationVault key={registration.id} session={session} registration={registration} recovered={recovered} mayRecover={recovery !== null} onUnreadable={setUnreadable} notify={notify} /> : children}
      {recovery && <KeyRecovery session={session} needed={unreadable} onReauthenticate={recovery.onReauthenticate} onRecovered={() => setRecovered(count => count + 1)} />}
    </div>
  );
}

/** What stands in place of the list, or beside it. */
type Mode = { kind: "list" } | { kind: "entry" | "compare"; entryId: string } | { kind: "new"; serial: number } | { kind: "edit"; entry: EditedEntry; withDotenv: boolean };
const LIST: Mode = { kind: "list" };

function RegistrationVault({ session, registration, recovered, mayRecover, onUnreadable, notify }: {
  session: VaultSession;
  registration: VaultRegistration;
  recovered: number;
  mayRecover: boolean;
  onUnreadable: (unreadable: boolean) => void;
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const { id, mappingVersion, archived, access } = registration;
  const readable = offered(access.read);
  const writable = offered(access.write) && !archived;
  const auditable = offered(access.audit);
  const listable = readable || offered(access.write);

  const metadata = useChangeRevision(["metadata"], id);
  const [saved, setSaved] = useState(0);
  const revision = `${metadata} ${saved} ${recovered}`;
  const list = useVaultList(session, "vault.list", id, readable, revision);
  const entries = useMemo(() => list.value?.entries ?? [], [list.value]);
  const reason = list.failure?.reason ?? null;
  useEffect(() => { onUnreadable(reason === "vault_unreadable"); return () => onUnreadable(false); }, [onUnreadable, reason]);

  const [mode, setMode] = useState<Mode>(LIST);
  const [tab, setTab] = useState("entries");
  const [query, setQuery] = useState("");
  const [opening, setOpening] = useState(false);
  const [editFailure, setEditFailure] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const refresh = useCallback(() => setSaved(count => count + 1), []);
  const readEntry = useCallback<ReadEntry>(entryId => session.read("vault.read", { registrationId: id, entryId }), [id, session]);
  const leave = useLeave();

  const selectedId = mode.kind === "entry" || mode.kind === "compare" ? mode.entryId : mode.kind === "edit" ? mode.entry.entryId : null;
  const selected = entries.find(({ entryId }) => entryId === selectedId) ?? null;
  const limit = entries.length >= VAULT_MAX_ENTRIES;
  const blocked = limit ? t("vault.limitReached", { limit: VAULT_MAX_ENTRIES }) : null;
  const found = useMemo(() => searchEntries(entries, query), [entries, query]);

  const go = useCallback((next: Mode) => { setEditFailure(null); setMode(next); }, []);
  const openEntry = useCallback((entryId: string) => { if (selectedId !== entryId || mode.kind !== "entry") leave(() => go({ kind: "entry", entryId })); }, [go, leave, mode.kind, selectedId]);
  const create = useCallback(() => { if (mode.kind !== "new") leave(() => go({ kind: "new", serial: Date.now() })); }, [go, leave, mode.kind]);
  const edit = useCallback(async (entryId: string, withDotenv: boolean) => {
    if (opening) return;
    setOpening(true);
    setEditFailure(null);
    try {
      const { name, revision: from, values } = await readEntry(entryId);
      // The user may have gone elsewhere meanwhile, and the values go with the answer.
      setMode(current => (current.kind === "entry" && current.entryId === entryId ? { kind: "edit", withDotenv, entry: { entryId, name, revision: from, values } } : current));
    } catch (cause) {
      setEditFailure(cause instanceof VaultFailure ? cause.message : t("vault.read.failed"));
    } finally {
      setOpening(false);
    }
  }, [opening, readEntry, t]);
  /** Back to the list, with the focus on the entry that was open. */
  const back = useCallback(() => {
    go(LIST);
    requestAnimationFrame(() => {
      const row = selectedId === null ? null : document.querySelector<HTMLElement>(`[data-vault-open="${CSS.escape(selectedId)}"]`);
      (row ?? document.querySelector<HTMLElement>("[data-vault-new]"))?.focus();
    });
  }, [go, selectedId]);

  useCommands("view", useMemo<Command[]>(() => (writable ? [
    { id: "vault.new", title: t("vault.new"), icon: Plus, shortcut: "n", run: create, ...(blocked === null ? {} : { disabled: blocked }) },
  ] : []), [blocked, create, t, writable]));

  let detail: ReactNode = null;
  if (mode.kind === "new" || mode.kind === "edit") {
    const entry = mode.kind === "edit" ? mode.entry : null;
    detail = (
      <EntryEditor key={mode.kind === "edit" ? mode.entry.entryId : mode.serial} session={session} registrationId={id} mappingVersion={mappingVersion} entry={entry}
        storedRevision={selected?.revision ?? null} taken={entries.map(({ name }) => name)} withDotenv={mode.kind === "edit" && mode.withDotenv} readEntry={readEntry} notify={notify}
        onSaved={entryId => { refresh(); go(readable ? { kind: "entry", entryId } : LIST); }}
        onOpen={name => { const stored = entries.find(candidate => candidate.name === name); if (stored) go({ kind: "entry", entryId: stored.entryId }); }} onClose={() => (entry ? go({ kind: "entry", entryId: entry.entryId }) : back())} onStale={refresh} />
    );
  } else if (mode.kind === "compare" && selected) {
    detail = <EntryCompare entry={selected} entries={entries} readEntry={readEntry} onBack={() => go({ kind: "entry", entryId: selected.entryId })} />;
  } else if (selected) {
    detail = (
      <div className="grid min-w-0 content-start gap-3">
        {editFailure && <Alert variant="destructive"><AlertDescription>{editFailure}</AlertDescription></Alert>}
        <SelectedEntry key={selected.entryId} entry={selected} readEntry={readEntry} writable={writable} comparable={entries.length > 1} onBack={back}
          onEdit={edit} onCompare={go} notify={notify} onOutdated={refresh} />
      </div>
    );
  }

  const newButton = writable && (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      {blocked && <span className="text-xs text-muted-foreground">{blocked}</span>}
      <Button type="button" variant={detail ? "outline" : "default"} onClick={create} disabled={limit} data-vault-new><Plus aria-hidden />{t("vault.new")}</Button>
    </div>
  );
  let content: ReactNode;
  if (!readable) {
    content = <div className="grid gap-4">{detail ?? <ViewEmpty title={t("vault.writeOnly")} description={t("vault.writeOnlyHint")} action={newButton} />}</div>;
  } else if (!list.value) {
    content = list.failure ? <Unopened failure={list.failure} mayRecover={mayRecover} onRetry={list.refresh} /> : <ViewLoading shape="table" />;
  } else if (entries.length === 0 && !detail) {
    content = <ViewEmpty title={t("vault.none")} description={t(writable ? "vault.noneHint" : "vault.noneReadOnly")} action={newButton} />;
  } else {
    // An open editor keeps its place, and with it the draft, when the first entry appears beside it.
    const listed = entries.length > 0;
    content = (
      <div className="grid min-w-0 gap-4">
        {list.failure && <div className="grid gap-1"><ViewStale at={list.receivedAt} onRefresh={list.refresh} /><p className="text-xs text-muted-foreground">{list.failure.message}</p></div>}
        {listed && <div className={cn("flex flex-wrap items-center justify-between gap-3", detail && "max-lg:hidden")}>
          <ViewSearch className="min-w-48 flex-1 sm:max-w-sm" value={query} onChange={event => setQuery(event.target.value)} placeholder={t("vault.search")} aria-label={t("vault.search")}
            onKeyDown={event => {
              if (event.key !== "ArrowDown") return;
              event.preventDefault();
              document.querySelector<HTMLElement>("[data-vault-open]")?.focus();
            }} />
          {newButton}
        </div>}
        <div className={cn("grid min-w-0 gap-6", listed && detail && "lg:grid-cols-[17rem_minmax(0,1fr)]")}>
          {listed && <div className={cn("min-w-0", detail && "max-lg:hidden")}>
            {found.length === 0 ? <ViewEmpty title={t("vault.noEntryFound", { query: query.trim() })} action={<Button type="button" variant="outline" size="sm" onClick={() => setQuery("")}>{t("vault.clearSearch")}</Button>} />
              : <EntryList found={found} selected={selectedId} compact={detail !== null} now={now} onOpen={openEntry} />}
          </div>}
          {detail}
        </div>
      </div>
    );
  }

  const history = <VaultHistory session={session} registrationId={id} entries={entries} revision={revision} />;
  return (
    <div className="grid min-w-0 gap-4" aria-busy={list.loading || opening || undefined}>
      {archived && <Alert><AlertDescription>{t("vault.archived")}</AlertDescription></Alert>}
      {listable && auditable ? (
        <Tabs value={tab} onValueChange={next => leave(() => setTab(next))} className="min-w-0 gap-4">
          <TabsList><TabsTrigger value="entries">{t("vault.entries")}</TabsTrigger><TabsTrigger value="history">{t("vault.history.title")}</TabsTrigger></TabsList>
          <TabsContent value="entries" className="min-w-0">{content}</TabsContent>
          <TabsContent value="history" className="min-w-0">{history}</TabsContent>
        </Tabs>
      ) : listable ? content : <section aria-labelledby="vault-history-heading" className="grid min-w-0 gap-2"><h2 id="vault-history-heading" className="text-base font-semibold">{t("vault.history.title")}</h2>{history}</section>}
      {listable && <p className="flex max-w-prose items-start gap-2 text-xs text-pretty text-muted-foreground"><KeyRound aria-hidden className="mt-0.5 size-3.5 shrink-0" />{t("vault.about")}</p>}
    </div>
  );
}

/** Gives the detail stable callbacks for its own entry. */
function SelectedEntry({ entry, onEdit, onCompare, ...props }: Omit<Parameters<typeof EntryDetail>[0], "onEdit" | "onCompare"> & {
  entry: VaultEntryDto;
  onEdit: (entryId: string, withDotenv: boolean) => Promise<void>;
  onCompare: (mode: Mode) => void;
}) {
  const { entryId } = entry;
  const edit = useCallback((withDotenv: boolean) => void onEdit(entryId, withDotenv), [entryId, onEdit]);
  const compare = useCallback(() => onCompare({ kind: "compare", entryId }), [entryId, onCompare]);
  return <EntryDetail entry={entry} onEdit={edit} onCompare={compare} {...props} />;
}

/** `set -C` refuses to overwrite: a key that is replaced takes every Vault it opens with it. */
const MAKE_KEY = "(set -C; umask 077; mkdir -p ~/.config/worktree-control && head -c 32 /dev/urandom > ~/.config/worktree-control/dev-vault.key)";

/** The Vault did not open: what is missing, and who can do something about it. */
function Unopened({ failure, mayRecover, onRetry }: { failure: VaultFailure; mayRecover: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  if (failure.reason === "vault_unreadable") return <ViewFailed title={t("vault.unreadable.title")} detail={t(mayRecover ? "vault.unreadable.recover" : "vault.unreadable.ask")} onRetry={onRetry} />;
  if (failure.reason !== "vault_unavailable") return <ViewFailed title={t("vault.unread")} detail={failure.message} onRetry={onRetry} />;
  return (
    <div className="grid gap-4" data-vault-setup>
      <ViewFailed title={t("vault.setup.title")} detail={t("vault.setup.explain")} onRetry={onRetry} />
      <ol className="grid min-w-0 max-w-prose list-decimal grid-cols-1 gap-3 pl-5 text-sm">
        <li>{t("vault.setup.file")}
          <span className="mt-1 flex min-w-0 items-start gap-1 rounded-md bg-muted px-2 py-1.5"><code className="min-w-0 text-xs break-all">{MAKE_KEY}</code><CopyButton value={MAKE_KEY} label={t("vault.setup.copyCommand")} /></span>
        </li>
        <li>{t("vault.setup.variable")}<SettingName name="WORKTREE_CONTROL_DEV_VAULT_KEY_FILE" /></li>
        <li>{t("vault.setup.restart")}</li>
      </ol>
      <p className="max-w-prose text-sm text-muted-foreground">{t("vault.setup.keep")}</p>
    </div>
  );
}
