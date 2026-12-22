"use client";

import { useEffect, useRef } from "react";

import { ClaimRenewer } from "@/features/projects/claim-renewal";
import { failureStopsRenewal } from "@/features/projects/registration-actions";
import type { RegistrationView, RegistrationViews } from "@/features/projects/registry-claims";

/**
 * Renews the claims this session holds while the user works (see `claim-renewal.ts` for the rules). Only a
 * significant, trusted user action counts as work: a pointer press or a key press. Scrolling, focus, a refresh, a
 * poll and a visibility change never do, and nothing is remembered across a reload or a reopened tab.
 *
 * `enabled` is false without a live session; it ends the renewal at once. `allowed` is the permission and
 * archived-project check of one registration.
 */
export function useClaimRenewal({ views, enabled, allowed, renew }: {
  views: RegistrationViews;
  enabled: boolean;
  allowed: (view: RegistrationView) => boolean;
  renew: (registrationId: string) => Promise<void>;
}) {
  const renewer = useRef<ClaimRenewer | null>(null);
  const latest = useRef({ allowed, renew });
  useEffect(() => { latest.current = { allowed, renew }; }, [allowed, renew]);

  useEffect(() => {
    if (!enabled) return undefined;
    const current = new ClaimRenewer({
      renew: registrationId => latest.current.renew(registrationId),
      allowed: view => latest.current.allowed(view),
      stops: failureStopsRenewal,
    });
    renewer.current = current;
    const onActivity = (event: Event) => { if (event.isTrusted && !document.hidden) current.activity(); };
    document.addEventListener("pointerdown", onActivity, true);
    document.addEventListener("keydown", onActivity, true);
    return () => {
      document.removeEventListener("pointerdown", onActivity, true);
      document.removeEventListener("keydown", onActivity, true);
      current.stop();
      renewer.current = null;
    };
  }, [enabled]);

  useEffect(() => { renewer.current?.setViews(views); }, [views, enabled]);
}
