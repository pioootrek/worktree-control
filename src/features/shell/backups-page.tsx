"use client";

import { BackupsView, RestoreWatch } from "./lazy-parts";
import type { ViewProps } from "./view-props";

export function BackupsPage({ workspace: { access, knowledge, notify }, onRestoring }: ViewProps) {
  if (!knowledge) return null;
  return (
    <BackupsView credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost} notify={notify}
      mode={knowledge.mode} accountId={access.accountId} onRestoring={onRestoring} />
  );
}

/** A restore goes on while the backups are not on screen. */
export function RestoreElsewhere({ workspace: { access, knowledge }, onRestoring }: Pick<ViewProps, "workspace" | "onRestoring">) {
  if (!knowledge) return null;
  return (
    <RestoreWatch credential={knowledge.credential} coordination={knowledge.coordination} onSessionLost={knowledge.onSessionLost}
      mode={knowledge.mode} accountId={access.accountId} onRestoring={onRestoring} />
  );
}
