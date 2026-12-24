"use client";

import { BookOpen } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { type Command, useCommands } from "@/features/commands";
import { useI18n } from "@/i18n/provider";

export interface ListedRecord<Value> { key: string; title: string; hint?: string; value: Value }

/** Offers the records a list has already read in the palette. `records` must stay the same object between renders. */
export function useRecordCommands<Value>(records: readonly ListedRecord<Value>[], onOpen: (value: Value) => void) {
  const { t } = useI18n();
  const open = useRef(onOpen);
  useEffect(() => { open.current = onOpen; });
  useCommands("knowledge", useMemo<Command[]>(() => (records.length === 0 ? [] : [{
    id: "knowledge.open", title: t("knowledge.command.open"), icon: BookOpen,
    choices: records.map(({ key, title, hint, value }) => ({ id: `knowledge.open.${key}`, title, hint, run: () => open.current(value) })),
  }]), [records, t]));
}
