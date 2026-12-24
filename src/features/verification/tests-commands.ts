"use client";

import { FlaskConical, Play, RotateCcw } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { type Command, useCommands } from "@/features/commands";
import { type ConfiguredSnapshot, presetParts } from "@/features/configuration/configuration-model";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import { enqueueTest, type EnqueueControls } from "./enqueue-test";
import type { TestRow } from "./run-table";
import { lastTestChoice, type TestChoice } from "./test-choice";
import { runPlace } from "./test-results-model";

const RECENT_RUNS = 20;

/** What the palette offers in the Tests view, from the runs and worktrees it has already read. */
export function useTestsCommands({ runnable, rows, aggregate, enqueue, configurationFor, setError, onRun, onOpen }: {
  /** The registrations whose tests the session may run. */
  runnable: readonly ConfiguredSnapshot[];
  /** The listed runs, newest first. */
  rows: readonly TestRow[];
  aggregate: boolean;
  enqueue: EnqueueControls;
  configurationFor: (registrationId: string) => ConfigurationControls;
  setError: (message: string | null) => void;
  /** Opens the form of a new run. */
  onRun: () => void;
  onOpen: (row: TestRow) => void;
}) {
  const { t } = useI18n();
  /** The registrations with a request unanswered: a command chosen twice queues once. */
  const [sending, setSending] = useState<readonly string[]>([]);
  const runAgain = useCallback(async (registrationId: string, choice: TestChoice) => {
    if (sending.includes(registrationId)) return;
    setSending(current => [...current, registrationId]);
    const failure = await enqueueTest(enqueue, { registrationId, ...choice, mappingVersion: configurationFor(registrationId).mappingVersion(registrationId) }, t);
    setSending(current => current.filter(id => id !== registrationId));
    if (failure !== null) setError(failure);
  }, [configurationFor, enqueue, sending, setError, t]);

  useCommands("view", useMemo(() => {
    const commands: Command[] = [];
    if (runnable.length > 0) commands.push({ id: "tests.run", title: t("tests.run"), icon: Play, run: onRun });
    for (const { project, worktrees } of runnable) {
      const choice = lastTestChoice(enqueue.session?.owner, project.id);
      const tree = choice && worktrees.find(({ path, prunable }) => path === choice.worktreePath && !prunable);
      if (!choice || !tree) continue;
      commands.push({
        id: `tests.again.${project.id}`, title: t("tests.runAgain"), icon: RotateCcw,
        hint: [presetParts(choice.presetId).name, tree.branch ?? tree.path, ...(aggregate ? [project.name] : [])].join(" · "),
        run: () => void runAgain(project.id, choice),
        ...(sending.includes(project.id) ? { disabled: t("tests.command.sending") } : {}),
      });
    }
    if (rows.length > 0) commands.push({
      id: "tests.open", title: t("tests.command.open"), icon: FlaskConical,
      choices: rows.slice(0, RECENT_RUNS).map(row => ({
        id: `tests.open.${row.run.runId}`, title: row.presetName,
        hint: [t(`testPhase.${row.result}`), runPlace(row), ...(aggregate ? [row.snapshot.project.name] : [])].join(" · "),
        run: () => onOpen(row),
      })),
    });
    return commands;
  }, [aggregate, enqueue, onOpen, onRun, rows, runAgain, runnable, sending, t]));
}
