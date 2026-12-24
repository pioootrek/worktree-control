"use client";

import { useCallback, useState } from "react";

import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import type { WorkspaceSession } from "./workspace-session";

const STORAGE_NAME = "project-selection";
const STORAGE_VERSION = 1;

interface StoredProjectSelection {
  version: typeof STORAGE_VERSION;
  projectId: string;
}

function readSelection(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<StoredProjectSelection>;
    return parsed.version === STORAGE_VERSION && typeof parsed.projectId === "string" ? parsed.projectId : null;
  } catch {
    return null;
  }
}

/**
 * The registration (or `ALL_PROJECTS`) a session works in when the address names none, null before the first choice. It
 * may not be listed any more. The installation starts from the choice this browser remembers; an account's choice ends
 * with its session, because the next one in this browser may belong to somebody else. For the browser only.
 */
export function useProjectSelection(kind: WorkspaceSession["kind"]) {
  const remembered = kind !== "account";
  const [choice, setChoice] = useState(() => (remembered ? readSelection(readStoredValue(window.localStorage, STORAGE_NAME)) : null));
  const choose = useCallback((projectId: string) => {
    setChoice(projectId);
    if (!remembered) return;
    const stored: StoredProjectSelection = { version: STORAGE_VERSION, projectId };
    writeStoredValue(window.localStorage, STORAGE_NAME, JSON.stringify(stored));
  }, [remembered]);
  /** `keep` holds a project that was opened, but not chosen, for this session alone. */
  return { choice, choose, keep: setChoice };
}

/** Removes the account's choice that an earlier build stored. */
export function removeAccountSelection(): void {
  try {
    removeStoredValue(window.localStorage, "account-project-selection");
  } catch {
    // Without storage nothing was stored.
  }
}
