"use client";

import { useId, useMemo, useState } from "react";
import { AlertTriangle, Clock, LockKeyhole, Play, RefreshCw, RotateCcw, Square, UnlockKeyhole } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ConfirmDialog, ForceReleaseDialog, ForceStopDialog } from "@/features/projects/confirm-dialog";
import type { RegistrationStatus, RegistrationSummary, RegistrationWorktrees } from "@/features/projects/project-reads-client";
import type { RuntimeAction } from "@/features/projects/registration-actions";
import type { RegistrationControls } from "@/features/projects/use-registration-actions";
import { useForceTarget } from "@/features/projects/use-force-target";
import { useI18n } from "@/i18n/provider";
import type { ProjectPermission } from "@/shared/contracts/operations";

/**
 * The claim and managed-server actions of one registration on the account Projects tab (D3-4/D3-5). The account's
 * own session sends them as the shared operations (`claim.*`, `runtime.*`) with its tab's coordination handle,
 * exactly as the installation dashboard does; nothing here reaches an installation endpoint.
 *
 * `permissions` is the account's hint from `session.describe` for this project; an action is offered only when the
 * hint lists the permission that action needs, and the controller decides every request again. Without the hint
 * (not read yet, or the description was truncated) nothing is offered. Stop, restart, switch and a forced release
 * ask for confirmation first. A failure is shown here in fixed localized text, never the controller's message.
 */
export function AccountRegistrationControls({ registration, controls, permissions, worktrees, nameId }: {
  registration: RegistrationStatus | RegistrationSummary;
  controls: RegistrationControls;
  /** The account's permissions on the project; null when they were not read. */
  permissions: ReadonlySet<ProjectPermission> | null;
  /** Worktrees found for this registration when the account asked for them; they offer targets. */
  worktrees: RegistrationWorktrees | null;
  /** The element that names the registration, for the buttons' description. */
  nameId: string;
}) {
  const { t } = useI18n();
  const targetId = useId();
  const { view } = controls;
  const [choice, setChoice] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"stop" | "restart" | "switch" | "force" | "forceStop" | null>(null);
  const force = useForceTarget(controls);

  const selectedPath = "selectedWorktreePath" in registration ? registration.selectedWorktreePath : null;
  const targets = useMemo(() => {
    const paths = [
      registration.worktreePath, selectedPath, view.claimWorktreePath,
      ...(worktrees?.worktrees ?? []).filter(tree => !tree.prunable).map(tree => tree.path),
    ];
    return paths.filter((path, index): path is string => path !== null && path !== "" && paths.indexOf(path) === index);
  }, [registration.worktreePath, selectedPath, view.claimWorktreePath, worktrees]);
  const target = targets.includes(choice) ? choice : targets[0] ?? "";

  if (permissions === null) return null;
  const canClaim = permissions.has("claims:manage");
  const canRun = permissions.has("runtime:control");
  const canForce = permissions.has("runtime:administer");
  if (!canClaim && !canRun && !canForce) {
    return <p className="text-xs text-muted-foreground" data-registration-controls="none">{t("accountControls.readOnly")}</p>;
  }

  const heldByOther = view.relation === "other";
  const running = registration.phase === "running";
  const transitioning = registration.phase === "starting" || registration.phase === "stopping";
  // A registration with the `none` preset has no managed server: a claim there protects the worktree only.
  const noServer = "managedServer" in registration && registration.managedServer === false;
  const live = running || transitioning;
  const busy = pending !== null || !controls.ready;
  const run = async (name: string, send: () => Promise<void>) => {
    setPending(name);
    setFailure(null);
    try {
      await send();
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  };
  const operate = (action: RuntimeAction) => run(action, () => controls.operate(action, target));
  /** The forced release reads its exact target when the confirmation opens; the forced stop reads the holder it names. */
  const openForce = (next: "force" | "forceStop") => { if (next === "force") force.prepare(); else void controls.load(); setConfirm(next); };
  const closeConfirm = (open: boolean) => { if (!open) { setConfirm(null); force.reset(); } };
  const confirmText = (action: "stop" | "restart" | "switch") => t(`accountControls.confirm.${action}`, {
    name: registration.name, worktree: target,
  });

  return (
    <div className="grid min-w-0 gap-2 border-t border-border pt-3" role="group" aria-label={t("accountControls.title")} data-registration-controls={registration.registrationId} aria-busy={pending !== null}>
      <p className="text-xs font-medium text-muted-foreground">{t("accountControls.title")}</p>
      {targets.length === 0
        ? <p className="text-xs text-muted-foreground">{t("accountControls.noTarget")}</p>
        : (
          <div className="grid min-w-0 gap-1.5 sm:max-w-md">
            <Label htmlFor={targetId} className="text-xs">{t("accountControls.target")}</Label>
            <select id={targetId} className="h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2 font-mono text-xs" value={target}
              onChange={event => setChoice(event.target.value)} disabled={busy}>
              {targets.map(path => <option key={path} value={path}>{path}</option>)}
            </select>
          </div>
        )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {canClaim && view.relation === "none" && !view.archived && (
          <Button size="sm" variant="outline" aria-describedby={nameId} disabled={busy || !target} data-claim-action="acquire"
            onClick={() => void run("acquire", () => controls.reserve("acquire", target))}>
            <LockKeyhole aria-hidden className="size-4" />{t("project.reserve")}
          </Button>
        )}
        {canClaim && view.relation === "own" && (
          <>
            {/* An archived project's claim can only be released. */}
            {!view.archived && (
              <Button size="sm" variant="outline" aria-describedby={nameId} disabled={busy} data-claim-action="renew"
                onClick={() => void run("renew", () => controls.reserve("renew", target))}>
                <Clock aria-hidden className="size-4" />{t("registration.renew")}
              </Button>
            )}
            <Button size="sm" variant="outline" aria-describedby={nameId} disabled={busy} data-claim-action="release"
              onClick={() => void run("release", () => controls.reserve("release", target))}>
              <UnlockKeyhole aria-hidden className="size-4" />{t("project.release")}
            </Button>
          </>
        )}
        {canForce && heldByOther && (
          <Button size="sm" variant="outline" aria-describedby={nameId} aria-haspopup="dialog" disabled={busy} data-claim-action="force-release"
            onClick={() => openForce("force")}>
            <UnlockKeyhole aria-hidden className="size-4" />{t("project.forceRelease")}
          </Button>
        )}
        {/* Stops another session's server and leaves its claim held; a different act from the forced release above. */}
        {canForce && heldByOther && live && !noServer && (
          <Button size="sm" variant="outline" aria-describedby={nameId} aria-haspopup="dialog" disabled={busy} data-runtime-action="force-stop"
            onClick={() => openForce("forceStop")}>
            <Square aria-hidden className="size-4" />{t("registration.forceStop")}
          </Button>
        )}
        {canRun && !noServer && (
          <>
            {!running && (
              <Button size="sm" variant="outline" aria-describedby={nameId} disabled={busy || transitioning || heldByOther || !target} data-runtime-action="start"
                onClick={() => void operate("start")}>
                <Play aria-hidden className="size-4" />{t("row.start")}
              </Button>
            )}
            {running && (
              <>
                <Button size="sm" variant="outline" aria-describedby={nameId} aria-haspopup="dialog" disabled={busy || heldByOther} data-runtime-action="stop"
                  onClick={() => setConfirm("stop")}>
                  <Square aria-hidden className="size-4" />{t("row.stop")}
                </Button>
                <Button size="sm" variant="outline" aria-describedby={nameId} aria-haspopup="dialog" disabled={busy || heldByOther} data-runtime-action="restart"
                  onClick={() => setConfirm("restart")}>
                  <RotateCcw aria-hidden className="size-4" />{t("row.restart")}
                </Button>
                <Button size="sm" variant="outline" aria-describedby={nameId} aria-haspopup="dialog" data-runtime-action="switch"
                  disabled={busy || heldByOther || !target || target === registration.worktreePath} onClick={() => setConfirm("switch")}>
                  <RefreshCw aria-hidden className="size-4" />{t("row.switch")}
                </Button>
              </>
            )}
          </>
        )}
      </div>
      {noServer && <p className="text-xs text-muted-foreground" data-registration-no-server>{t("accountControls.noServer")}</p>}
      {pending !== null && <p role="status" className="text-xs text-muted-foreground">{t("accountControls.working")}</p>}
      {failure !== null && (
        <Alert variant="destructive" data-registration-failure>
          <AlertTriangle aria-hidden /><AlertDescription className="break-words">{failure}</AlertDescription>
        </Alert>
      )}
      <ConfirmDialog open={confirm === "stop" || confirm === "restart" || confirm === "switch"} onOpenChange={open => { if (!open) setConfirm(null); }}
        title={`${t(`row.${confirm === "restart" || confirm === "switch" ? confirm : "stop"}`)} · ${registration.name}`}
        description={confirmText(confirm === "restart" || confirm === "switch" ? confirm : "stop")}
        confirmLabel={t(`row.${confirm === "restart" || confirm === "switch" ? confirm : "stop"}`)} disabled={busy}
        onConfirm={() => { if (confirm === "stop" || confirm === "restart" || confirm === "switch") void operate(confirm); }} />
      <ForceReleaseDialog open={confirm === "force"} onOpenChange={closeConfirm} target={force} name={registration.name}
        disabled={busy} onReload={force.prepare}
        onConfirm={() => { const exact = force.target; if (exact) void run("force-release", () => controls.reserve("force-release", target, exact)); }} />
      <ForceStopDialog open={confirm === "forceStop"} onOpenChange={closeConfirm} holderKind={view.holderKind} name={registration.name}
        disabled={busy} onConfirm={() => void operate("force-stop")} />
    </div>
  );
}
