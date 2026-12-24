"use client";

import { useEffect, useState } from "react";
import type { EditorMode } from "./knowledge-editor";

/** The open editor, kept in the address so that a reload and the browser's Back find it again. */
export function useEditorMode() {
  const [mode, setMode] = useState<EditorMode | null>(null);
  useEffect(() => {
    const sync = () => {
      const value = new URLSearchParams(window.location.search).get("knowledgeEditor");
      setMode(value && ["thread", "task", "reply", "from_thread", "edit"].includes(value) ? value as EditorMode : null);
    };
    const timer = setTimeout(sync, 0);
    window.addEventListener("popstate", sync);
    return () => { clearTimeout(timer); window.removeEventListener("popstate", sync); };
  }, []);
  const changeMode = (next: EditorMode | null) => {
    setMode(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("knowledgeEditor", next); else url.searchParams.delete("knowledgeEditor");
    window.history.replaceState(null, "", url);
  };
  return [mode, changeMode] as const;
}
