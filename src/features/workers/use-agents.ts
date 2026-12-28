"use client";

import { useEffect, useRef, useState } from "react";

import { accountOperations, isAbort, isUnauthenticated, toProjectId } from "@/features/account-admin/account-admin-client";
import type { OperationCredential } from "@/features/operations/operation-client";
import { liveTokens, tokenState } from "@/features/account-admin/account-admin-model";

export interface Agent {
  accountId: string;
  /** The label of its newest token that works: an account itself has no name. */
  label: string | null;
  /** Whether it holds the executor role on the project; null when the roles could not be read. */
  executor: boolean | null;
  /** Whether it has a token that works now; null when that is not known. */
  token: boolean | null;
}
export interface Agents {
  state: "loading" | "read" | "failed";
  /** The active agent accounts, those with the executor role first. */
  items: readonly Agent[];
  /** The installation has more accounts than were read. */
  more: boolean;
}

/** The account's ID, and before it the name a person gave its token, where the accounts were read. */
export function namedAccount({ items }: Agents, accountId: string): string {
  const label = items.find(agent => agent.accountId === accountId)?.label ?? null;
  return label === null ? accountId : `${label} (${accountId})`;
}

/** The accounts come twenty at a time; an installation with more than this many is searched by typing the ID. */
const MAX_PAGES = 25;
const NONE: Agents = Object.freeze({ state: "loading", items: [], more: false });

/** The agent accounts a worker of the project can sign in with; only for a signed-in administrator. Read again for every `moment`, not for null. */
export function useAgents(credential: OperationCredential, projectId: string, onSessionLost: () => void, moment: "list" | "form" | "setup" | null): Agents {
  const [agents, setAgents] = useState<Agents>(NONE);
  const lost = useRef(onSessionLost);
  useEffect(() => { lost.current = onSessionLost; }, [onSessionLost]);
  const [asked, setAsked] = useState(projectId);
  if (asked !== projectId) { setAsked(projectId); setAgents(NONE); }

  useEffect(() => {
    if (moment === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const operations = accountOperations(credential);
    const roles = async (): Promise<Set<string> | null> => {
      const project = toProjectId(projectId);
      if (project === null) return null;
      const holders = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { items, nextCursor }: Awaited<ReturnType<typeof operations.roles>> = await operations.roles({ projectId: project, cursor }, signal);
        for (const { accountId, roles: held } of items) if (held.includes("executor")) holders.add(accountId);
        if (nextCursor === null) return holders;
        cursor = nextCursor;
      }
      return null;
    };
    const accounts = async () => {
      const found: Omit<Agent, "executor">[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { items, nextCursor }: Awaited<ReturnType<typeof operations.list>> = await operations.list({ cursor }, signal);
        for (const account of items) {
          if (account.kind !== "agent" || account.status !== "active") continue;
          const now = Date.now(), { count, more } = liveTokens(account, now);
          const [newest] = account.tokens.filter(token => tokenState(token, now) === "active").sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
          found.push({ accountId: account.accountId, label: newest?.label ?? null, token: count > 0 ? true : more ? null : false });
        }
        if (nextCursor === null) return { found, more: false };
        cursor = nextCursor;
      }
      return { found, more: true };
    };
    const orNull = <T,>(part: Promise<T>) => part.catch((cause: unknown) => {
      if (isAbort(cause) || isUnauthenticated(cause)) throw cause;
      return null;
    });
    void Promise.all([orNull(accounts()), orNull(roles())]).then(([list, holders]) => {
      if (signal.aborted) return;
      if (list === null) { setAgents({ state: "failed", items: [], more: false }); return; }
      const items = list.found.map(agent => ({ ...agent, executor: holders === null ? null : holders.has(agent.accountId) }));
      setAgents({ state: "read", more: list.more, items: items.sort((a, b) => Number(b.executor) - Number(a.executor) || (a.accountId < b.accountId ? -1 : 1)) });
    }, (cause: unknown) => {
      if (signal.aborted) return;
      if (isUnauthenticated(cause)) lost.current(); else setAgents({ state: "failed", items: [], more: false });
    });
    return () => controller.abort();
  }, [credential, moment, projectId]);

  return agents;
}
