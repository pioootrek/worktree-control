"use client";

import { BackupsView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

const MODES = { installation: "token", open: "open", account: "better-auth" } as const;

export function BackupsPage({ session, account, workspace: { knowledge, notify }, onRestoring }: ViewProps) {
  if (!knowledge) return null;
  return (
    <BackupsView credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} notify={notify}
      mode={MODES[session.kind]} accountId={account?.id ?? null} onRestoring={onRestoring} />
  );
}
