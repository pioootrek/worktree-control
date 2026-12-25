"use client";

import { FileUp, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type DragEvent } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { parseVaultDotenv, VAULT_DOTENV_BYTES, type VaultDotenvProblem } from "@/shared/contracts/vault-dotenv";
import { LIMITS, PROBLEM_KEYS, type VaultValues } from "./vault-model";

/** A .env text that is not read in yet: its problems were found, or the user is typing it. */
export interface UnreadDotenv {
  readonly text: string;
  readonly fileName: string | null;
  readonly problems: readonly VaultDotenvProblem[];
  /** The text is in its field; otherwise the page only says that there is one. */
  readonly shown: boolean;
}

/** Reads a text in, or gives it back as unread with its problems. */
export function readDotenv(text: string, fileName: string | null, shown: boolean): { values: VaultValues } | { unread: UnreadDotenv } {
  const parsed = parseVaultDotenv(text);
  return parsed.ok ? { values: parsed.values } : { unread: { text: text.replace(/\r\n/g, "\n"), fileName, problems: parsed.problems, shown } };
}

/**
 * Takes a .env as pasted text, a chosen file or a dropped one. Pasted or read text never appears by itself: a text
 * without problems goes straight to `onValues`, and one with problems is shown only when the user asks to correct it.
 */
export function DotenvSource({ unread, onUnread, disabled, onValues }: {
  unread: UnreadDotenv | null;
  onUnread: (unread: UnreadDotenv | null) => void;
  disabled: boolean;
  onValues: (values: VaultValues, fileName: string | null) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const text = unread?.shown ? unread.text : "";
  const [dragged, setDragged] = useState(false);
  /** The line to select once the text is in the field. */
  const [target, setTarget] = useState<number | null>(null);

  useEffect(() => {
    const area = field.current;
    if (target === null || !area) return;
    const lines = area.value.split("\n");
    const start = lines.slice(0, target - 1).reduce((length, line) => length + line.length + 1, 0);
    area.focus();
    area.setSelectionRange(start, start + (lines[target - 1]?.length ?? 0));
    setTarget(null);
  }, [target]);

  const take = (next: string, fileName: string | null, shown = false) => {
    const read = readDotenv(next, fileName, shown);
    if ("unread" in read) onUnread(read.unread);
    else {
      onUnread(null);
      onValues(read.values, fileName);
    }
  };
  const takeFile = async (chosen: File | undefined) => {
    if (!chosen) return;
    // A larger file is not a .env of this Vault, so it is not read at all.
    if (chosen.size > VAULT_DOTENV_BYTES) onUnread({ text: "", fileName: chosen.name, problems: [{ line: 0, reason: "text_too_long" }], shown: false });
    // A dropped folder cannot be read, and holds no variable either.
    else take(await chosen.text().catch(() => ""), chosen.name);
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setDragged(false);
    if (disabled) return;
    const [dropped] = event.dataTransfer.files;
    if (dropped) void takeFile(dropped);
    else {
      const content = event.dataTransfer.getData("text/plain");
      if (content !== "") take(content, null);
    }
  };
  const correct = (line: number | null) => {
    if (unread) onUnread({ ...unread, shown: true });
    setTarget(line === null || line === 0 ? 1 : line);
  };

  return (
    <div className="grid min-w-0 gap-3" data-vault-dotenv>
      <div className={cn("grid min-w-0 gap-2 rounded-lg border border-dashed p-3 transition-colors motion-reduce:transition-none", dragged && "border-primary bg-primary/5")}
        onDragOver={event => { event.preventDefault(); setDragged(!disabled); }} onDragLeave={() => setDragged(false)} onDrop={drop}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={`${id}-text`}>{t("vault.dotenv.label")}</Label>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => file.current?.click()}><FileUp aria-hidden />{t("vault.dotenv.choose")}</Button>
          <input ref={file} type="file" className="hidden" tabIndex={-1} aria-label={t("vault.dotenv.choose")}
            onChange={event => { void takeFile(event.target.files?.[0]); event.target.value = ""; }} />
        </div>
        <Textarea id={`${id}-text`} ref={field} value={text} disabled={disabled} autoFocus autoComplete="off" spellCheck={false} rows={text === "" ? 2 : 8}
          placeholder={t("vault.dotenv.placeholder")} aria-describedby={`${id}-hint`} className="max-h-80 resize-y font-mono text-xs"
          onChange={event => {
            const next = event.target.value;
            onUnread(next === "" ? null : { fileName: null, problems: [], ...unread, text: next, shown: true });
          }}
          onPaste={event => {
            if (text !== "") return;
            event.preventDefault();
            take(event.clipboardData.getData("text/plain"), null);
          }} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id={`${id}-hint`} className="min-w-0 grow basis-60 text-xs text-muted-foreground">{t("vault.dotenv.hint", LIMITS)}</p>
          {text !== "" && <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => take(text, unread?.fileName ?? null, true)}>{t("vault.dotenv.read")}</Button>}
        </div>
      </div>
      {unread && (unread.problems.length > 0 || !unread.shown) && (
        <div role="alert" className="grid gap-2 rounded-lg border border-destructive/30 p-3 text-sm" data-vault-dotenv-problems>
          <p className="flex items-start gap-2 font-medium"><TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
            <span className="min-w-0 break-words">{unread.problems.length === 0 ? t("vault.dotenv.hidden") : unread.fileName === null ? t("vault.dotenv.refused") : t("vault.dotenv.refusedFile", { file: unread.fileName })}</span></p>
          <ul className="grid gap-1.5 sm:pl-6">
            {unread.problems.map(({ line, reason }, index) => (
              <li key={index} className="grid gap-x-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                {line === 0 ? <span className="text-muted-foreground">{t("vault.dotenv.whole")}</span>
                  : <button type="button" className="w-fit rounded-sm font-medium underline underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => correct(line)}>{t("vault.dotenv.line", { line })}</button>}
                <span className="min-w-0 text-muted-foreground">{t(PROBLEM_KEYS[reason], LIMITS)}</span>
              </li>
            ))}
          </ul>
          {unread.text !== "" && text === "" && (
            <Button type="button" variant="outline" size="sm" className="w-fit sm:ml-6" onClick={() => correct(unread.problems[0]?.line ?? null)}>{t("vault.dotenv.correct")}</Button>
          )}
        </div>
      )}
    </div>
  );
}
