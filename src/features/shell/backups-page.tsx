"use client";

import { BackupsView, RestoreWatch } from "./lazy-parts";
import type { ViewProps } from "./view-props";

const MODES = { installation: "token", open: "open", account: "better-auth" } as const;

export function BackupsPage({ session, account, workspace: { knowledge, notify }, onRestoring }: ViewProps) {
  if (!knowledge) return null;
  return (
    <BackupsView credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} notify={notify}
      mode={MODES[session.kind]} accountId={account?.id ?? null} onRestoring={onRestoring} />
  );
}

/** An accepted restore goes on while another view is open. */
export function RestoreElsewhere({ session, account, workspace: { knowledge }, onRestoring }: Pick<ViewProps, "session" | "account" | "workspace" | "onRestoring">) {
  if (!knowledge) return null;
  return (
    <RestoreWatch credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost}
      mode={MODES[session.kind]} accountId={account?.id ?? null} onRestoring={onRestoring} />
  );
}
