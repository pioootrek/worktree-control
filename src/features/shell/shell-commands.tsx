"use client";

import {
  Clock, Copy, ExternalLink, FolderCog, FolderGit2, FolderPlus, GitBranch, Languages, Layers, LockKeyhole, LogOut, Moon, Play, RefreshCw, RotateCcw, Search, Square, Sun, UnlockKeyhole,
  type LucideIcon,
} from "lucide-react";
import { useMemo } from "react";

import { type Command, useCommands } from "@/features/commands";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { ALL_PROJECTS } from "@/features/dashboard/project-navigation";
import { viewOf } from "@/features/projects/registry-claims";
import { isReserve, useWorktreeActionHost, worktreeName, type WorktreeTarget } from "@/features/projects/worktree-action-host";
import type { WorktreeAction, WorktreeActionId } from "@/features/projects/worktree-actions";
import { serverAddress } from "@/features/projects/worktree-server";
import { useI18n } from "@/i18n/provider";
import { writeClipboard } from "@/lib/clipboard";
import { registrationState } from "./project-combobox";
import type { OpenProjectDialog } from "./use-project-dialog";
import type { Workspace } from "./use-workspace-actions";
import type { ThemeControl } from "./user-menu";
import type { ViewId } from "./view-address";
import type { ViewDef } from "./views";

const ACTION_ICONS: Record<WorktreeActionId, LucideIcon> = {
  open: ExternalLink, start: Play, switch: RefreshCw, restart: RotateCcw, stop: Square, "force-stop": Square,
  acquire: LockKeyhole, renew: Clock, release: UnlockKeyhole, "force-release": UnlockKeyhole,
};
const focused = () => (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);

interface ShellCommandsProps {
  workspace: Workspace;
  views: readonly ViewDef[];
  onOpenView: (view: ViewId) => void;
  /** Null in Knowledge itself, which has its own search on screen. */
  onSearchKnowledge: (() => void) | null;
  onChooseProject: (value: string) => void;
  onChooseWorktree: (target: WorktreeTarget) => void;
  /** The worktree the commands of "This worktree" act on. */
  current: WorktreeTarget | null;
  /** Null while project management cannot be opened. */
  openProjectDialog: OpenProjectDialog | null;
  mayCreateProject: boolean;
  theme: ThemeControl;
  onSignOut?: () => void;
}

/** What the palette offers in every view, from what the workspace has already read: it never reads or scans. */
export function ShellCommands({ workspace, views, onOpenView, onSearchKnowledge, onChooseProject, onChooseWorktree, current, openProjectDialog, mayCreateProject, theme, onSignOut }: ShellCommandsProps) {
  const { t, locale, setLocale } = useI18n();
  const host = useWorktreeActionHost();
  const { data: { projects }, registryProjects, registryViews, refreshList, notify } = workspace;

  const snapshot = current ? projects.find(({ project }) => project.id === current.registrationId) : undefined;
  useCommands("worktree", useMemo(() => {
    if (!current || !snapshot) return [];
    const copy = (value: string) => () => void writeClipboard(value).then(copied => notify(copied ? t("copy.done") : t("shell.copyByHand", { value })));
    const branch = snapshot.worktrees.find(({ path }) => path === current.path)?.branch;
    const url = snapshot.runtime.phase === "running" && snapshot.runtime.worktreePath === current.path ? serverAddress(snapshot, window.location.origin) : null;
    // The heading names this worktree. The server or the claim may be on another one, and then the command says so.
    const serverPath = snapshot.runtime.worktreePath;
    const claimPath = viewOf(registryViews, current.registrationId).claimWorktreePath;
    const elsewhere = (id: WorktreeActionId) =>
      id === "switch" && serverPath !== null ? t("shell.command.serverOn", { branch: worktreeName(snapshot, serverPath) })
        : id === "acquire" && claimPath !== null && claimPath !== current.path ? t("shell.command.claimOn", { branch: worktreeName(snapshot, claimPath) }) : undefined;
    const command = ({ id, title, disabled, reason }: WorktreeAction): Command => ({
      id: `worktree.${id}`, title: t(title), icon: ACTION_ICONS[id], hint: elsewhere(id), run: () => host.run(id, current, focused()),
      ...(disabled ? { disabled: t(reason ?? "shell.command.notNow") } : {}),
    });
    const actions = host.actionsOf(current);
    const onClaim = ({ id }: WorktreeAction) => id !== "open" && isReserve(id);
    // By how often each is wanted: the server, what is copied, then the claim.
    const commands = actions.filter(action => !onClaim(action)).map(command);
    commands.push({ id: "worktree.copy.path", title: t("copy.path"), icon: Copy, hint: current.path, run: copy(current.path) });
    if (branch) commands.push({ id: "worktree.copy.branch", title: t("copy.branch"), icon: Copy, run: copy(branch) });
    if (url) commands.push({ id: "worktree.copy.url", title: t("copy.url"), icon: Copy, hint: url, run: copy(url) });
    return [...commands, ...actions.filter(onClaim).map(command)];
  }, [current, host, notify, registryViews, snapshot, t]), current && snapshot ? `${snapshot.project.name} · ${worktreeName(snapshot, current.path)}` : undefined);

  useCommands("navigation", useMemo(() => views.map<Command>(({ id, label, icon, key }) => (
    { id: `view.${id}`, title: t(label), icon, shortcut: `g ${key}`, run: () => onOpenView(id) }
  )), [onOpenView, t, views]));

  useCommands("projects", useMemo(() => {
    const commands: Command[] = [];
    if (projects.length > 0) {
      const parents = new Map(registryProjects.flatMap(({ projectId, name, registrationIds }) => (projectId === null ? [] : registrationIds.map(id => [id, name] as const))));
      commands.push({
        id: "project.choose", title: t("shell.command.project"), icon: FolderGit2, shortcut: "g p",
        choices: [
          { id: `project.choose.${ALL_PROJECTS}`, title: t("projectSwitcher.all"), icon: Layers, run: () => onChooseProject(ALL_PROJECTS) },
          ...projects.map(snapshot => ({
            id: `project.choose.${snapshot.project.id}`, title: snapshot.project.name, icon: FolderGit2, hint: projectHint(snapshot, parents.get(snapshot.project.id), registrationState(snapshot, registryViews, t)),
            run: () => onChooseProject(snapshot.project.id),
          })),
        ],
      });
    }
    commands.push({ id: "project.refresh", title: t("shell.refreshList"), icon: RefreshCw, run: refreshList });
    if (openProjectDialog) {
      commands.push({ id: "project.manage", title: t("project.manage"), icon: FolderCog, run: () => openProjectDialog("manage", { trigger: focused() }) });
      if (mayCreateProject) commands.push({ id: "project.create", title: t("add.trigger"), icon: FolderPlus, run: () => openProjectDialog("create", { trigger: focused() }) });
    }
    return commands;
  }, [mayCreateProject, onChooseProject, openProjectDialog, projects, refreshList, registryProjects, registryViews, t]));

  useCommands("worktrees", useMemo(() => {
    const choices = projects.flatMap(({ project, worktrees }) => worktrees.map(({ path, branch }) => ({
      id: `worktree.choose.${project.id}.${path}`, title: branch ?? "detached HEAD", icon: GitBranch, hint: `${project.name} · ${path}`,
      run: () => onChooseWorktree({ registrationId: project.id, path }),
    })));
    return choices.length > 0 ? [{ id: "worktree.choose", title: t("shell.command.worktree"), icon: GitBranch, choices }] : [];
  }, [onChooseWorktree, projects, t]));

  useCommands("knowledge", useMemo(() => (
    onSearchKnowledge ? [{ id: "knowledge.search", title: t("shell.command.searchKnowledge"), icon: Search, run: onSearchKnowledge }] : []
  ), [onSearchKnowledge, t]));

  const { dark, toggle } = theme;
  useCommands("preferences", useMemo(() => {
    const commands: Command[] = [
      { id: "preferences.theme", title: t(dark ? "theme.light" : "theme.dark"), icon: dark ? Sun : Moon, run: toggle },
      { id: "preferences.language", title: t("language.label"), icon: Languages, run: () => setLocale(locale === "pl" ? "en" : "pl") },
    ];
    if (onSignOut) commands.push({ id: "session.signOut", title: t("access.signOut"), icon: LogOut, run: onSignOut });
    return commands;
  }, [dark, locale, onSignOut, setLocale, t, toggle]));

  return null;
}

/** The parent project is named where the registration's own name does not say it. */
const projectHint = ({ project }: ConfiguredSnapshot, parent: string | undefined, state: string | undefined) => [state, parent === project.name ? undefined : parent, project.repositoryPath].filter(Boolean).join(" · ") || undefined;
