"use client";

import { useCallback, useSyncExternalStore } from "react";

import { readStoredValue, storageKey, writeStoredValue } from "@/lib/browser-storage";
import type { WorkspaceSession } from "./workspace-session";

export const ALL_PROJECTS = "__all_projects__";

/** An account sees other registrations than the installation, so each has a choice of its own. */
const STORAGE_NAMES: Record<WorkspaceSession["kind"], string> = {
  installation: "project-selection", open: "project-selection", account: "account-project-selection",
};
const STORAGE_VERSION = 1;

interface StoredProjectSelection {
  version: typeof STORAGE_VERSION;
  projectId: string;
}

const SELECTION_EVENT = "worktree-control-project-selection-change";

function readSelection(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<StoredProjectSelection>;
    return parsed.version === STORAGE_VERSION && typeof parsed.projectId === "string" ? parsed.projectId : null;
  } catch {
    return null;
  }
}

const getServerSnapshot = () => null;

/** The registration chosen last in this browser (or `ALL_PROJECTS`), null before the first choice. It may not be listed any more. */
export function useProjectSelection(kind: WorkspaceSession["kind"]): { selectedProjectId: string | null; selectProject: (projectId: string) => void } {
  const name = STORAGE_NAMES[kind];
  const subscribe = useCallback((notify: () => void) => {
    const onStorage = (event: StorageEvent) => { if (event.key === storageKey(name)) notify(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SELECTION_EVENT, notify);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SELECTION_EVENT, notify);
    };
  }, [name]);
  const getSnapshot = useCallback(() => readSelection(readStoredValue(window.localStorage, name)), [name]);
  const selectedProjectId = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const selectProject = useCallback((projectId: string) => {
    const stored: StoredProjectSelection = { version: STORAGE_VERSION, projectId };
    writeStoredValue(window.localStorage, name, JSON.stringify(stored));
    window.dispatchEvent(new Event(SELECTION_EVENT));
  }, [name]);

  return { selectedProjectId, selectProject };
}
