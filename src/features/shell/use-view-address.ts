"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { addressOf, type AddressDetails, viewAt, withProject, type ViewAddress, type ViewId } from "./view-address";

export type OpenView = (view: ViewId, options?: Pick<AddressDetails, "rolesProject" | "knowledgeTab">) => void;

/** `leaving` is the project on screen until now; the entry left behind names it, so that Back shows it again. */
type OpenAddress = (view: ViewId, details: AddressDetails, leaving: string | null) => void;

/**
 * The view and project the address names, and the way to others, which the browser's Back undoes. For the browser only.
 * While `held` says that leaving would lose something, Back stays here and `leave` asks first.
 */
export function useViewAddress({ held, leave }: { held: () => boolean; leave: (proceed: () => void) => void }): [ViewAddress, OpenAddress] {
  const [address, setAddress] = useState(() => viewAt(window.location.search));
  /** The address on screen, which a step in the history has already replaced when it is reported. */
  const shown = useRef("");
  useEffect(() => {
    shown.current = window.location.href;
    const sync = () => {
      if (held()) {
        window.history.pushState(null, "", shown.current);
        leave(() => window.history.back());
        return;
      }
      shown.current = window.location.href;
      setAddress(viewAt(window.location.search));
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [held, leave]);
  const open = useCallback<OpenAddress>((view, details, leaving) => {
    setAddress({ view, project: details.project ?? null, rolesProject: details.rolesProject ?? null });
    const current = window.location.href;
    const named = leaving !== null && viewAt(window.location.search).project === null ? withProject(current, leaving) : current;
    const href = addressOf(view, current, details);
    if (named !== current) window.history.replaceState(null, "", named);
    if (href !== named) window.history.pushState(null, "", href);
    shown.current = window.location.href;
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);
  return [address, open];
}

/** Takes the project out of the address on screen, for a session that ended. */
export function forgetAddressedProject(): void {
  window.history.replaceState(null, "", withProject(window.location.href, null));
}
