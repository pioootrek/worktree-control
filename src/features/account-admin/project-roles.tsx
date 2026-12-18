"use client";

import { forwardRef, useCallback, useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { AlertTriangle, ChevronLeft, ChevronRight, FolderKey, LoaderCircle, RefreshCw, ShieldAlert, UserPlus, X } from "lucide-react";
import {
  isAccountNotFound, isForbidden, isResourceHidden, isRevisionConflict, isSensitiveProjectRole, mayHaveTakenEffect, newIntentKey, projectRoles,
  recipientAccepts, roleRecipient, toAccountId, toProjectId, tookEffect,
  type AccountAdminCredential, type AccountId, type AccountOperationError, type ProjectId, type ProjectRole, type RoleChangeResult,
  type RoleListItem, type RoleRevision,
} from "./account-admin-client";
import { AdminRefusal, AttemptError, IneffectiveRole, describeAdminError, describeRoleChangeError, focusable } from "./account-admin-views";
import type { AccountMutationResult } from "./use-account-administration";
import { useProjectRoles, type ProjectRoles as Roles } from "./use-project-roles";

/** Account mode authenticates only with the same-origin HttpOnly session cookie. */
const SESSION_CREDENTIAL: AccountAdminCredential = Object.freeze({ kind: "session" });
const RECENT_LIMIT = 8;

type T = ReturnType<typeof useI18n>["t"];

/**
 * The Roles view of the account-mode dashboard: the roles of one project, for
 * anyone the server lets manage them (a project maintainer or an installation
 * administrator). It never reads the account list, so a maintainer without
 * `accounts:manage` can use it: a grant names the exact account ID.
 *
 * The project comes from the URL (`rolesProject`), so Back and Forward move
 * between projects; each project mounts its own panel, which cancels the
 * previous project's reads and mutations and drops its rows. Projects opened
 * here are suggested again while the view stays mounted; nothing is stored.
 */
export function ProjectRolesView({ currentAccountId, projectId, onOpenProject, onSessionLost, onReauthenticate }: {
  currentAccountId: string;
  /** The `rolesProject` URL parameter as given; validated here before any request. */
  projectId: string | null;
  onOpenProject: (projectId: ProjectId) => void;
  onSessionLost: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const valid = projectId === null ? null : toProjectId(projectId);
  const [recent, setRecent] = useState<ProjectId[]>([]);
  useEffect(() => {
    if (!valid) return;
    // Deferred past the effect body; the list only suggests IDs already typed or linked in this view.
    const id = valid;
    void Promise.resolve().then(() => setRecent(current => [id, ...current.filter(entry => entry !== id)].slice(0, RECENT_LIMIT)));
  }, [valid]);

  return (
    <section aria-labelledby="roles-heading" className="grid gap-5" data-project-roles>
      <div className="grid gap-1">
        <h2 id="roles-heading" className="text-lg font-semibold">{t("accountRoles.title")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t("accountRoles.intro")}</p>
      </div>
      <ProjectChooser key={projectId ?? ""} initial={projectId ?? ""} recent={recent} onOpen={onOpenProject} />
      {projectId === null ? (
        <p className="text-sm text-muted-foreground">{t("accountRoles.project.choose")}</p>
      ) : valid === null ? (
        <Alert variant="destructive" data-roles-invalid-project><AlertTriangle aria-hidden /><AlertDescription>{t("accountRoles.project.invalid")}</AlertDescription></Alert>
      ) : (
        <ProjectRolesPanel
          key={valid}
          projectId={valid}
          currentAccountId={currentAccountId}
          onSessionLost={onSessionLost}
          onReauthenticate={onReauthenticate}
        />
      )}
    </section>
  );
}

function ProjectChooser({ initial, recent, onOpen }: { initial: string; recent: ProjectId[]; onOpen: (projectId: ProjectId) => void }) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const inputId = useId();
  const listId = useId();
  const submit = () => {
    const parsed = toProjectId(value);
    setInvalid(parsed === null);
    if (parsed) onOpen(parsed);
  };
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); submit(); }} data-roles-project-form>
      <div className="grid min-w-0 flex-1 basis-64 gap-1.5">
        <Label htmlFor={inputId}>{t("accountRoles.project.label")}</Label>
        <Input
          id={inputId}
          value={value}
          list={recent.length ? listId : undefined}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          aria-invalid={invalid || undefined}
          aria-describedby={`${inputId}-help`}
          onChange={event => { setValue(event.target.value); setInvalid(false); }}
        />
        {recent.length > 0 && <datalist id={listId}>{recent.map(id => <option key={id} value={id} />)}</datalist>}
        <p id={`${inputId}-help`} className={cn("text-xs", invalid ? "text-destructive" : "text-muted-foreground")}>
          {t(invalid ? "accountRoles.project.invalid" : "accountRoles.project.help")}
        </p>
      </div>
      <Button type="submit" className="mb-6" disabled={!value}><FolderKey aria-hidden />{t("accountRoles.project.open")}</Button>
    </form>
  );
}

const roleName = (t: T, role: ProjectRole) => t(`accountRoles.role.${role}`);
/** This attempt's own refusal (403, or 404 once the project is hidden) states that its change committed before the release was refused. */
const committedBeforeRefusal = (result: AccountMutationResult<unknown>) =>
  result.outcome === "refused" && (isForbidden(result.error) || isResourceHidden(result.error)) && tookEffect(result.error);

/** The roles of one project, keyed by it: a project change remounts this and discards everything it held. */
function ProjectRolesPanel({ projectId, currentAccountId, onSessionLost, onReauthenticate }: {
  projectId: ProjectId;
  currentAccountId: string;
  onSessionLost: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * What this panel's own mutation proved before the refusal of its release
   * ended the epoch: `selfDemoted` for this session's own `maintainer`
   * revocation, `saved` for any other change, each only when that refusal
   * states the effect committed. Neither names an account, so it outlives the
   * refusal it explains. A restart clears it, and so does any page released
   * after it. A released result is never one: it proves access at that
   * moment, and a later refusal has its own cause.
   */
  const [lostAfterSave, setLostAfterSave] = useState<"selfDemoted" | "saved" | null>(null);
  const accessProven = useCallback(() => setLostAfterSave(null), []);
  /** The open grant dialog, by a number unique to each opening. */
  const [granting, setGranting] = useState<number | null>(null);
  const openings = useRef(0);
  const [revoking, setRevoking] = useState<RevokeRequest | null>(null);
  /** The panel's persistent heading: focus lands here when a dialog or its control did not survive. */
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const grantTrigger = useRef<HTMLButtonElement>(null);
  /**
   * A grant dialog closed into its own re-read (a success or a conflict
   * refresh) while that re-read disabled the trigger: focus waits on the
   * heading and returns to the trigger once the page is ready again.
   */
  const triggerAfterRead = useRef(false);
  /** The session ended: the sign-in screen owns focus from now on. */
  const signInOwnsFocus = useRef(false);
  const reset = useCallback(() => { triggerAfterRead.current = false; setNotice(null); setGranting(null); setRevoking(null); }, []);
  const lost = useCallback(() => { signInOwnsFocus.current = true; onSessionLost(); }, [onSessionLost]);
  const roles = useProjectRoles({ credential: SESSION_CREDENTIAL, projectId, onUnauthenticated: lost, onAuthorityReset: reset, onPageReleased: accessProven });
  const { access, list } = roles;
  const allowed = access === "allowed";
  const refusal = access === "denied" || access === "disabled" || access === "unauthenticated" || access === "hidden" ? access : null;
  const page = list.page;
  const ready = allowed && page !== null && list.phase !== "loading";

  // Opening a project moves focus to its heading once.
  useEffect(() => { heading.current?.focus(); }, []);
  /**
   * Return focus after a dialog closed: to the candidate when it is still
   * present, visible and enabled, else to the panel heading. Never while the
   * sign-in screen owns focus.
   */
  const restoreFocus = useCallback((candidate: HTMLElement | null) => {
    if (signInOwnsFocus.current) return;
    (focusable(candidate) ? candidate : heading.current)?.focus();
  }, []);
  // Losing authority removes the rows and controls; focus that went with them lands on the heading, never on the page body.
  const previousAccess = useRef(access);
  useEffect(() => {
    const before = previousAccess.current;
    previousAccess.current = access;
    if (before !== "allowed" || !refusal || refusal === "unauthenticated" || signInOwnsFocus.current) return;
    const active = document.activeElement;
    if (active === document.body || !focusable(active)) heading.current?.focus();
  }, [access, refusal]);
  // The re-read a grant dialog closed into is ready: the trigger takes focus back, unless the user already moved it.
  useEffect(() => {
    if (!ready || !triggerAfterRead.current) return;
    triggerAfterRead.current = false;
    const active = document.activeElement;
    if (signInOwnsFocus.current || (active !== heading.current && active !== document.body)) return;
    if (focusable(grantTrigger.current)) grantTrigger.current.focus();
  }, [ready]);

  const reload = () => { setLostAfterSave(null); signInOwnsFocus.current = false; roles.reload(); };
  const changed = (result: RoleChangeResult, expectedRevision: RoleRevision) => {
    const role = roleName(t, result.role as ProjectRole);
    const key = result.granted
      ? (result.changed ? "accountRoles.grant.done" : "accountRoles.grant.unchanged")
      : (result.changed ? "accountRoles.revoke.done" : "accountRoles.revoke.unchanged");
    setNotice(t(key, { id: result.accountId, role }));
    roles.settle({ expectedRevision, revision: result.revision });
  };

  return (
    <section aria-labelledby="roles-project-heading" className="grid gap-4" data-roles-project={projectId}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h3 id="roles-project-heading" ref={heading} tabIndex={-1} className="min-w-0 break-all text-base font-semibold outline-none" data-roles-focus>
          {t("accountRoles.project.heading", { id: projectId })}
        </h3>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={refusal ? reload : roles.refresh} disabled={access === "pending" && list.phase === "loading"}>
            <RefreshCw aria-hidden />{t("accountAdmin.refresh")}
          </Button>
          <Button ref={grantTrigger} type="button" disabled={!ready} aria-describedby={!allowed && !refusal ? "roles-grant-unavailable" : undefined}
            onClick={() => { setNotice(null); openings.current += 1; setGranting(openings.current); }}>
            <UserPlus aria-hidden />{t("accountRoles.grant.open")}
          </Button>
        </div>
        {!allowed && !refusal && <p id="roles-grant-unavailable" className="w-full text-xs text-muted-foreground">{t("accountRoles.grant.pending")}</p>}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className="empty:hidden">
        {allowed && notice && <Alert variant="success" role="presentation" data-roles-notice><AlertDescription className="break-words">{notice}</AlertDescription></Alert>}
      </div>
      {refusal ? (
        <AdminRefusal access={refusal} onRetry={reload} scope="accountRoles">
          {lostAfterSave && (
            <span className="max-w-prose font-medium" data-saved-before-loss={lostAfterSave}>
              {t(lostAfterSave === "selfDemoted" ? "accountRoles.selfDemoted" : "accountRoles.savedBeforeLoss")}
            </span>
          )}
        </AdminRefusal>
      ) : (
        <RoleList
          ref={listHeading}
          roles={roles}
          currentAccountId={currentAccountId}
          canChange={ready}
          onRevoke={(item, role) => {
            if (!page) return;
            setNotice(null);
            setRevoking({ accountId: item.accountId, role, expectedRevision: page.revision, key: newIntentKey(), opening: ++openings.current });
          }}
          onPage={() => setNotice(null)}
        />
      )}
      {allowed && granting !== null && page && (
        <GrantRoleDialog
          key={granting}
          projectId={projectId}
          revision={page.revision}
          roles={roles}
          onClose={() => { const opening = granting; setGranting(current => (current === opening ? null : current)); }}
          returnFocus={rereading => {
            // The trigger stays, but it is disabled while the page is re-read and after a refusal. A re-read this dialog
            // started gives it focus back once the page is ready; a refusal leaves focus on the heading.
            triggerAfterRead.current = rereading && grantTrigger.current?.disabled === true && !signInOwnsFocus.current;
            restoreFocus(grantTrigger.current);
          }}
          onGranted={changed}
          onSavedBeforeLoss={() => setLostAfterSave("saved")}
          onConflictRefresh={() => { setGranting(null); roles.refresh(); }}
          onReauthenticate={onReauthenticate}
        />
      )}
      {allowed && revoking && (
        <RevokeRoleDialog
          key={revoking.opening}
          projectId={projectId}
          request={revoking}
          isSelf={revoking.accountId === currentAccountId}
          roles={roles}
          onClose={() => { const opening = revoking.opening; setRevoking(current => (current?.opening === opening ? null : current)); }}
          returnFocus={completed => {
            // A completed revocation removes its control once the page is re-read, and a refusal removes every control
            // and the list heading with them.
            const control = `[data-revoke-role="${revoking.accountId}:${revoking.role}"]`;
            restoreFocus(completed ? listHeading.current : document.querySelector<HTMLButtonElement>(control));
          }}
          onRevoked={changed}
          onSavedBeforeLoss={self => setLostAfterSave(self ? "selfDemoted" : "saved")}
          onConflictRefresh={() => { setRevoking(null); roles.refresh(); }}
          onReauthenticate={onReauthenticate}
        />
      )}
    </section>
  );
}

interface RevokeRequest { accountId: AccountId; role: ProjectRole; expectedRevision: RoleRevision; key: string; opening: number }

/**
 * The current page of accounts holding roles. Each held role carries its own
 * labelled revoke control; a stored role the holder's kind cannot hold is
 * marked as giving no permissions and can still be revoked.
 */
const RoleList = forwardRef<HTMLHeadingElement, {
  roles: Roles;
  currentAccountId: string;
  canChange: boolean;
  onRevoke: (item: RoleListItem, role: ProjectRole) => void;
  onPage: () => void;
}>(function RoleList({ roles, currentAccountId, canChange, onRevoke, onPage }, ref) {
  const { t } = useI18n();
  const { list } = roles;
  const loading = list.phase === "loading";
  const items = list.page?.items ?? null;
  return (
    <section aria-labelledby="roles-list-heading" className="grid content-start gap-3" data-roles-list>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id="roles-list-heading" ref={ref} tabIndex={-1} className="text-sm font-semibold outline-none">{t("accountRoles.listHeading")}</h4>
        <span className="text-xs text-muted-foreground">{t("accountAdmin.page", { page: list.index + 1 })}</span>
      </div>
      {loading && !items && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("accountRoles.loading")}
        </p>
      )}
      {list.error && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-1">
            <span>{describeAdminError(t, list.error)}</span>
            {list.stale && <span>{t("accountAdmin.stale")}</span>}
          </AlertDescription>
        </Alert>
      )}
      {list.drifted && (
        <Alert variant="warning" data-roles-drifted>
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-2">
            <span>{t("accountRoles.drifted")}</span>
            <span><Button type="button" variant="outline" size="sm" onClick={() => { onPage(); roles.firstPage(); }}>{t("accountRoles.startOver")}</Button></span>
          </AlertDescription>
        </Alert>
      )}
      {items && items.length === 0 && (
        <p className="text-sm text-muted-foreground">{t(list.index === 0 ? "accountRoles.empty" : "accountRoles.emptyPage")}</p>
      )}
      {items && items.length > 0 && (
        <ul className="grid gap-2" aria-labelledby="roles-list-heading" aria-busy={loading || undefined}>
          {items.map(item => (
            <li key={item.accountId} className="grid gap-2 rounded-lg border border-border p-3 text-sm" data-roles-row={item.accountId}>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 break-all font-mono text-xs font-medium">{item.accountId}</span>
                {item.accountId === currentAccountId && <span className="text-xs text-muted-foreground">{t("accountRoles.you")}</span>}
              </span>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{t(`accountAdmin.kind.${item.kind}`)}</span>
                <Badge variant={item.status === "active" ? "secondary" : "outline"}>{t(`accountAdmin.status.${item.status}`)}</Badge>
                {item.status === "disabled" && <span>{t("accountRoles.disabledHolder")}</span>}
              </span>
              <ul className="flex flex-wrap gap-1.5" aria-label={t("accountRoles.heldRoles", { id: item.accountId })}>
                {item.roles.map(role => (
                  <li key={role} className="flex items-center gap-0.5 rounded-full border border-border py-0.5 pr-0.5 pl-2.5 text-xs">
                    <span className="font-medium">{roleName(t, role)}</span>
                    {isSensitiveProjectRole(role) && <><ShieldAlert className="size-3 text-muted-foreground" aria-hidden /><span className="sr-only">{t("accountRoles.sensitive")}</span></>}
                    {!recipientAccepts(role, item.kind) && <span className="pl-1"><IneffectiveRole data={`${item.accountId}:${role}`} /></span>}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="rounded-full"
                      disabled={!canChange}
                      data-revoke-role={`${item.accountId}:${role}`}
                      aria-label={t("accountRoles.revoke.label", { role: roleName(t, role), id: item.accountId })}
                      onClick={() => onRevoke(item, role)}
                    >
                      <X aria-hidden />
                    </Button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {(roles.hasPrevious || roles.hasNext) && (
        <nav aria-label={t("accountRoles.pagination")} className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!roles.hasPrevious || loading} onClick={() => { onPage(); roles.previousPage(); }}>
            <ChevronLeft aria-hidden />{t("accountAdmin.previousPage")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={!roles.hasNext || loading} onClick={() => { onPage(); roles.nextPage(); }}>
            {t("accountAdmin.nextPage")}<ChevronRight aria-hidden />
          </Button>
        </nav>
      )}
    </section>
  );
});

/**
 * A grant failure in words: an unknown recipient account, which concerns only
 * this request and keeps the dialog open, or a refused change. A missing or
 * hidden project never gets here: it ends the epoch and closes the dialog.
 */
function describeGrantError(t: T, error: AccountOperationError | null): string | undefined {
  if (isAccountNotFound(error)) return t("accountRoles.error.noAccount");
  return describeRoleChangeError(t, error);
}

function Target({ label, children, data }: { label: string; children: string; data?: string }) {
  return (
    <div className="grid gap-1">
      <span className="text-muted-foreground">{label}</span>
      <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-role-target={data}>{children}</code>
    </div>
  );
}

/**
 * Grant one project role to an exact account ID. The request is decided on
 * the revision of the page shown when the dialog opened. One intent key per
 * account and role: changing either is a different request with a new key,
 * and only an explicit retry of the same request after an unknown outcome
 * reuses it. A sensitive role needs the account ID typed again. Text that is
 * not an account ID is marked invalid as it is typed and cannot be sent.
 */
function GrantRoleDialog({ projectId, revision, roles, onClose, returnFocus, onGranted, onSavedBeforeLoss, onConflictRefresh, onReauthenticate }: {
  projectId: ProjectId;
  /** The revision of the page shown when the dialog opened; later reads never change this request. */
  revision: RoleRevision;
  roles: Roles;
  onClose: () => void;
  /** `rereading` when the grant succeeded or a conflict refresh started: the page is re-read and its trigger disabled meanwhile. */
  returnFocus: (rereading: boolean) => void;
  onGranted: (result: RoleChangeResult, expectedRevision: RoleRevision) => void;
  /** This dialog's own grant committed and its release was refused; the refusal already closed the dialog. */
  onSavedBeforeLoss: () => void;
  onConflictRefresh: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [expectedRevision] = useState(revision);
  const [accountText, setAccountText] = useState("");
  const [role, setRole] = useState<ProjectRole>("reader");
  const [typed, setTyped] = useState("");
  const [key, setKey] = useState(newIntentKey);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AccountOperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const group = useId();
  const accountInput = useId();
  const confirmInput = useId();
  const completed = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const accountId = toAccountId(accountText);
  /** Every non-empty prefix of a valid ID is valid, so this never flags an ID still being typed. */
  const accountInvalid = accountText !== "" && accountId === null;
  const sensitive = isSensitiveProjectRole(role);
  const confirmed = accountId !== null && (!sensitive || typed === accountId);
  const conflict = isRevisionConflict(error);
  /** A new account or role is a new request: a new key and no earlier answer. */
  const changeIntent = () => { setKey(newIntentKey()); setError(null); setAttempted(false); };

  const submit = async () => {
    if (pending || !accountId || !confirmed || conflict) return;
    setPending(true); setError(null);
    const input = { projectId, accountId, role, expectedRevision };
    const result = await roles.mutate((operations, signal) => operations.grantRole(input, key, signal));
    // The refusal unmounted this dialog with the rows; the panel keeps the generic confirmation.
    if (committedBeforeRefusal(result)) onSavedBeforeLoss();
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") { completed.current = true; onClose(); onGranted(result.value, expectedRevision); return; }
    if (result.outcome === "refused" || result.outcome === "discarded") { onClose(); return; }
    setAttempted(true);
    setError(result.error);
  };
  const uncertain = attempted && mayHaveTakenEffect(error);
  const conflictRefresh = () => { completed.current = true; onConflictRefresh(); };

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent closeLabel={t("common.close")} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(completed.current); }}>
        <DialogHeader>
          <DialogTitle>{t("accountRoles.grant.title")}</DialogTitle>
          <DialogDescription>{t("accountRoles.grant.description")}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <Target label={t("accountRoles.target.project")} data="project">{projectId}</Target>
          <div className="grid gap-1.5">
            <Label htmlFor={accountInput}>{t("accountRoles.grant.account")}</Label>
            <Input
              id={accountInput}
              value={accountText}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              disabled={pending}
              aria-invalid={accountInvalid || undefined}
              aria-describedby={`${accountInput}-help`}
              onChange={event => { setAccountText(event.target.value); setTyped(""); changeIntent(); }}
            />
            <p id={`${accountInput}-help`} className={cn("text-xs", accountInvalid ? "text-destructive" : "text-muted-foreground")}>
              {t(accountInvalid ? "accountRoles.grant.invalidAccount" : "accountRoles.grant.accountHelp")}
            </p>
          </div>
          <fieldset className="grid gap-2" disabled={pending}>
            <legend className="mb-1 font-medium">{t("accountRoles.grant.role")}</legend>
            {projectRoles.map(option => (
              <label key={option} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 has-[:checked]:border-primary has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50">
                <input type="radio" name={group} value={option} checked={role === option} className="mt-1" aria-describedby={`${group}-${option}`}
                  onChange={() => { if (option !== role) { setRole(option); setTyped(""); changeIntent(); } }} />
                <span className="grid gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium">
                    {roleName(t, option)}
                    {isSensitiveProjectRole(option) && <Badge variant="destructive">{t("accountRoles.sensitive")}</Badge>}
                    {roleRecipient(option) !== "any" && <Badge variant="outline">{t(`accountRoles.recipient.${roleRecipient(option) as "human" | "agent"}`)}</Badge>}
                  </span>
                  <span id={`${group}-${option}`} className="text-xs text-muted-foreground">{t(`accountRoles.roleHelp.${option}`)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {sensitive && (
            <div className="grid gap-3">
              <Alert variant="warning"><ShieldAlert aria-hidden /><AlertDescription>{t(`accountRoles.grant.sensitive.${role as "maintainer" | "secrets"}`)}</AlertDescription></Alert>
              <div className="grid gap-1.5">
                <Label htmlFor={confirmInput}>{t("accountRoles.confirmLabel")}</Label>
                <Input id={confirmInput} value={typed} autoComplete="off" spellCheck={false} disabled={pending || !accountId} onChange={event => setTyped(event.target.value)} />
              </div>
            </div>
          )}
          {error && (
            <AttemptError error={error} onReauthenticate={onReauthenticate} onConflictRefresh={conflictRefresh} message={describeGrantError(t, error)} />
          )}
          <DialogFooter>
            <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{t("common.cancel")}</Button></DialogClose>
            <Button type="submit" disabled={pending || !confirmed || conflict}>
              {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <UserPlus aria-hidden />}
              {t(uncertain ? "accountAdmin.retrySame" : "accountRoles.grant.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Revoke one held role after an explicit confirmation of the exact project,
 * account and role, decided on the revision of the page that showed it. One
 * key per opened dialog. Taking one's own `maintainer` role needs the account
 * ID typed: it may end this session's access to the project's roles. The
 * server then commits the revocation and refuses to release its answer (403
 * while the project stays visible, 404 once it is hidden); only such a
 * refusal that states the effect committed confirms the demotion, never one
 * that did not start, an unknown outcome or a refusal of another request.
 */
function RevokeRoleDialog({ projectId, request, isSelf, roles, onClose, returnFocus, onRevoked, onSavedBeforeLoss, onConflictRefresh, onReauthenticate }: {
  projectId: ProjectId;
  request: RevokeRequest;
  isSelf: boolean;
  roles: Roles;
  onClose: () => void;
  /** `completed` when the revocation succeeded or a conflict refresh started: its control is about to disappear or be disabled. */
  returnFocus: (completed: boolean) => void;
  /** A released result, reported as saved: it proves the caller still had access when it was released. */
  onRevoked: (result: RoleChangeResult, expectedRevision: RoleRevision) => void;
  /**
   * This dialog's own revocation committed and its release was refused; the
   * refusal already closed the dialog. `self` when it was this session's own
   * `maintainer` role.
   */
  onSavedBeforeLoss: (self: boolean) => void;
  onConflictRefresh: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AccountOperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  const inputId = useId();
  const completed = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const demotion = isSelf && request.role === "maintainer";
  const confirmed = !demotion || typed === request.accountId;
  const conflict = isRevisionConflict(error);

  const submit = async () => {
    if (pending || !confirmed || conflict) return;
    setPending(true); setError(null);
    const input = { projectId, accountId: request.accountId, role: request.role, expectedRevision: request.expectedRevision };
    const result = await roles.mutate((operations, signal) => operations.revokeRole(input, request.key, signal));
    // The refusal unmounted this dialog with the rows; the panel keeps the confirmation. Only this attempt's own refusal
    // stating a committed effect counts: never a discarded answer, an unknown outcome or one that did not start.
    if (committedBeforeRefusal(result)) onSavedBeforeLoss(demotion);
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") { completed.current = true; onClose(); onRevoked(result.value, request.expectedRevision); return; }
    if (result.outcome === "refused" || result.outcome === "discarded") { onClose(); return; }
    setAttempted(true);
    setError(result.error);
  };
  const uncertain = attempted && mayHaveTakenEffect(error);
  const conflictRefresh = () => { completed.current = true; onConflictRefresh(); };

  return (
    <AlertDialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <AlertDialogContent onCloseAutoFocus={event => { event.preventDefault(); returnFocus(completed.current); }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("accountRoles.revoke.title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("accountRoles.revoke.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <form className="grid gap-3 text-sm" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <Target label={t("accountRoles.target.project")} data="project">{projectId}</Target>
          <Target label={t("accountRoles.target.account")} data="account">{request.accountId}</Target>
          <Target label={t("accountRoles.target.role")} data="role">{roleName(t, request.role)}</Target>
          {demotion && (
            <>
              <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{t("accountRoles.revoke.self")}</AlertDescription></Alert>
              <div className="grid gap-1.5">
                <Label htmlFor={inputId}>{t("accountRoles.confirmLabel")}</Label>
                <Input id={inputId} value={typed} autoComplete="off" spellCheck={false} disabled={pending} onChange={event => setTyped(event.target.value)} />
              </div>
            </>
          )}
          {error && <AttemptError error={error} onReauthenticate={onReauthenticate} onConflictRefresh={conflictRefresh} />}
          <AlertDialogFooter>
            <AlertDialogCancel type="button" disabled={pending}>{t("common.cancel")}</AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={pending || !confirmed || conflict}>
              {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <X aria-hidden />}
              {t(uncertain ? "accountAdmin.retrySame" : "accountRoles.revoke.submit")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
