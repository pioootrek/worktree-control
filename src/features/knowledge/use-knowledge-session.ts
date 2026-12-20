"use client";

import { useEffect, useMemo } from "react";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { createKnowledgeSession, type KnowledgeCredential } from "./knowledge-client";

/** The credential named by its kind and token alone, so an equal credential in a new object keeps the session. */
function credentialOf(kind: ProjectReadCredential["kind"], token: string | undefined): ProjectReadCredential {
  return kind === "installation" || kind === "agent" ? { kind, token: token ?? "" } : { kind };
}

/**
 * The Knowledge credential of the current dashboard session and tab handle.
 * It stays the same object while the credential's kind and token, the handle
 * and the callback stay the same; any change makes a new session, so a lost
 * login of the previous one is no longer reported. The callback is reported
 * at most once per session and only while it is mounted.
 */
export function useKnowledgeSession(credential: ProjectReadCredential, coordination: TabCoordination, onSessionLost?: () => void): KnowledgeCredential {
  const kind = credential.kind;
  const token = "token" in credential ? credential.token : undefined;
  const session = useMemo(() => createKnowledgeSession(credentialOf(kind, token), coordination, onSessionLost), [kind, token, coordination, onSessionLost]);
  useEffect(() => session.activate(), [session]);
  return session.credential;
}
