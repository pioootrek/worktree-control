"use client";

import { useState } from "react";

import type { DiffRecord } from "@/lib/diff";

const same = (a: DiffRecord, b: DiffRecord): boolean => {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every(name => Object.hasOwn(b, name) && a[name] === b[name]);
};

/**
 * A form over settings that may change elsewhere while it is open. `shown` gives the settings a save would send, as
 * the user reads them; two drafts that show the same are the same.
 *
 * A form without changes follows `saved`, and so does one whose changes were saved. Otherwise a change made elsewhere
 * is `theirs`: the form keeps the user's draft and the caller asks which of the two holds before anything is sent.
 */
export function useSavedDraft<T extends object>(saved: T, shown: (settings: T) => DiffRecord) {
  const [state, setState] = useState({ base: saved, draft: saved });
  const current = shown(saved);
  const before = shown(state.base);
  const after = shown(state.draft);
  const moved = !same(current, before);
  const follow = moved && (same(after, before) || same(after, current));
  if (follow) setState({ base: saved, draft: saved });
  return {
    draft: state.draft,
    before,
    after,
    changed: !same(before, after),
    theirs: moved && !follow ? current : null,
    update: (patch: Partial<T>) => setState(({ base, draft }) => ({ base, draft: { ...draft, ...patch } })),
    /** Drops the user's changes for what is saved now. */
    reset: () => setState({ base: saved, draft: saved }),
    /** Keeps the user's draft, decided on what is saved now. */
    keep: () => setState(({ draft }) => ({ base: saved, draft })),
  };
}
