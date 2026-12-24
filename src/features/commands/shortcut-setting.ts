"use client";

import { useSyncExternalStore } from "react";

import { readStoredValue, storageKey, writeStoredValue } from "@/lib/browser-storage";

const STORAGE_NAME = "single-key-shortcuts";
const CHANGE_EVENT = "worktree-control-single-key-shortcuts-change";

/** On unless switched off (WCAG 2.1.4). The palette key has a modifier and always works. */
export const singleKeysEnabled = () => readStoredValue(window.localStorage, STORAGE_NAME) !== "off";

export function setSingleKeysEnabled(enabled: boolean) {
  writeStoredValue(window.localStorage, STORAGE_NAME, enabled ? "on" : "off");
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === storageKey(STORAGE_NAME)) notify(); };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

export const useSingleKeysEnabled = () => useSyncExternalStore(subscribe, singleKeysEnabled, () => true);
