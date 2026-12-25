"use client";

import { ChevronsUpDown, LockKeyhole } from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { type DiffKind, type DiffRecord, type DiffSegment, diffFields, diffLines, foldUnchanged } from "@/lib/diff";
import { cn } from "@/lib/utils";

/** Unchanged lines kept beside a difference. */
const CONTEXT_LINES = 3;
/** Rows one press reveals, so a long unchanged part cannot freeze the page. */
const REVEAL_STEP = 500;

type Side = "before" | "after";

interface DiffSides {
  /** What is compared, for example the name of the file or profile. */
  label: string;
  beforeLabel?: string;
  afterLabel?: string;
}

/** Shows two texts line by line. Side by side from `lg` where its own place is wide enough, otherwise in one column. */
export function DiffView({ before, after, ...sides }: DiffSides & { before: string; after: string }) {
  const { t, locale } = useI18n();
  const diff = useMemo(() => diffLines(before, after), [before, after]);
  const note = diff.replaced
    ? t("diff.replaced", { removed: diff.removed.toLocaleString(locale), added: diff.added.toLocaleString(locale) })
    : diff.added + diff.removed > 0 ? null
    : t(before === after ? "diff.none" : "diff.lineEndings");
  return (
    <DiffFrame {...sides} added={diff.added} removed={diff.removed} beforeText={before} afterText={after} note={note}>
      <Rows rows={diff.rows} context={CONTEXT_LINES} foldLabel={count => t("diff.showLines", { count })}>
        {index => {
          const { kind, before: left, after: right } = diff.rows[index];
          return (
            <Pair key={index}>
              <Cell side="before" kind={kind} segments={left?.segments ?? null} number={left?.number} />
              <Cell side="after" kind={kind} segments={right?.segments ?? null} number={right?.number} />
            </Pair>
          );
        }}
      </Rows>
    </DiffFrame>
  );
}

/** Shows two records field by field, in the look of `DiffView`. */
export function FieldDiffView({ before, after, masked, fieldLabel = name => name, ...sides }: DiffSides & {
  before: DiffRecord;
  after: DiffRecord;
  /** Names of secret fields: the page tells that they changed and never shows or copies their values. */
  masked?: readonly string[];
  fieldLabel?: (name: string) => string;
}) {
  const { t } = useI18n();
  const diff = diffFields(before, after, masked);
  const sideText = (side: Side) => diff.rows.flatMap(row => {
    const absent = row.kind === (side === "before" ? "added" : "removed");
    const value = row.masked ? t("diff.hidden") : row[side]?.map(segment => segment.text).join("");
    return absent ? [] : [`${fieldLabel(row.name)}: ${value}`];
  }).join("\n");
  return (
    <DiffFrame {...sides} added={diff.added} removed={diff.removed} beforeText={sideText("before")} afterText={sideText("after")}
      note={diff.added + diff.removed > 0 ? null : t("diff.none")}>
      {/* The heading already draws the line above the first field. */}
      <div className="-mt-px"><Rows rows={diff.rows} context={0} foldLabel={count => t("diff.showFields", { count })}>
        {index => {
          const row = diff.rows[index];
          return (
            <div key={index} className="border-t py-1">
              <div className="px-2 pb-0.5 font-sans break-words text-muted-foreground">{fieldLabel(row.name)}</div>
              <Pair>
                {row.masked ? <><MaskedCell side="before" kind={row.kind} /><MaskedCell side="after" kind={row.kind} /></> : (
                  <>
                    <Cell side="before" kind={row.kind} segments={row.before} />
                    <Cell side="after" kind={row.kind} segments={row.after} />
                  </>
                )}
              </Pair>
            </div>
          );
        }}
      </Rows></div>
    </DiffFrame>
  );
}

function DiffFrame({ label, beforeLabel, afterLabel, added, removed, beforeText, afterText, note, children }: DiffSides & {
  added: number;
  removed: number;
  beforeText: string;
  afterText: string;
  /** Replaces the rows when there is nothing to show line by line. */
  note: string | null;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const heading = (sign: string, name: string, text: string) => (
    <div className="flex min-w-0 items-center justify-between gap-1 px-2 py-1 text-muted-foreground">
      <span className="min-w-0 break-words"><span aria-hidden className="font-mono">{sign} </span>{name}</span>
      <CopyButton value={text} dropOn={text} label={t("diff.copySide", { side: name })} />
    </div>
  );
  return (
    <div role="group" aria-label={label} className="@container w-full min-w-0 rounded-lg border text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-b px-2 py-1.5">
        <span className="min-w-0 font-medium break-words">{label}</span>
        <span className="font-mono">
          <span aria-hidden><span className="text-success-foreground">+{added}</span> <span className="text-destructive">−{removed}</span></span>
          <span className="sr-only">{t("diff.counts", { added, removed })}</span>
        </span>
      </div>
      <div className="grid grid-cols-2 divide-x border-b">
        {heading("−", beforeLabel ?? t("diff.before"), beforeText)}
        {heading("+", afterLabel ?? t("diff.after"), afterText)}
      </div>
      {note ? <p className="px-2 py-3 text-muted-foreground">{note}</p> : <div className="relative overflow-hidden rounded-b-lg font-mono leading-5">{children}</div>}
    </div>
  );
}

function Rows({ rows, context, foldLabel, children }: {
  rows: readonly { kind: DiffKind }[];
  context: number;
  foldLabel: (count: number) => string;
  children: (index: number) => ReactNode;
}) {
  return foldUnchanged(rows, context).map(({ start, end, folded }) => (
    folded ? <Fold key={start} start={start} end={end} label={foldLabel}>{children}</Fold>
      : indexes(start, end).map(children)
  ));
}

const indexes = (start: number, end: number) => Array.from({ length: end - start }, (_, offset) => start + offset);

function Fold({ start, end, label, children }: { start: number; end: number; label: (count: number) => string; children: (index: number) => ReactNode }) {
  const [revealed, setRevealed] = useState(0);
  const rows = useRef<HTMLDivElement>(null);
  const shownEnd = Math.min(end, start + revealed);
  const next = Math.min(end - shownEnd, REVEAL_STEP);
  const reveal = () => {
    flushSync(() => setRevealed(shownEnd - start + next));
    // The button is gone after the last step, so the focus moves to what it revealed.
    if (shownEnd + next === end) rows.current?.focus({ preventScroll: true });
  };
  return (
    <div>
      <div ref={rows} tabIndex={-1} className="outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset">
        {indexes(start, shownEnd).map(children)}
      </div>
      {next > 0 && (
        <Button type="button" variant="ghost" size="xs" onClick={reveal}
          className="w-full rounded-none bg-muted/50 font-sans font-normal text-muted-foreground focus-visible:ring-inset motion-reduce:transition-none">
          <ChevronsUpDown aria-hidden />{label(next)}
        </Button>
      )}
    </div>
  );
}

function Pair({ children }: { children: ReactNode }) {
  return <div className="grid lg:@2xl:grid-cols-2">{children}</div>;
}

const TONE: Record<Side, { cell: string; word: string }> = {
  before: { cell: "border-destructive bg-destructive/10", word: "bg-destructive/25" },
  after: { cell: "border-success-foreground bg-success", word: "bg-success-foreground/25" },
};

/** The side a line or field is missing from, where the sides stand beside each other. */
const Absent = () => <div aria-hidden className="hidden bg-muted/50 lg:@2xl:block" />;
const signOf = (side: Side, same: boolean) => <span aria-hidden className="w-[2ch] shrink-0 font-mono font-semibold select-none">{same ? "" : side === "before" ? "−" : "+"}</span>;

/** One side of a secret field. What became of its value stands once; the side before it repeats only that there was one. */
function MaskedCell({ side, kind }: { side: Side; kind: DiffKind }) {
  const { t } = useI18n();
  if (kind === (side === "before" ? "added" : "removed")) return <Absent />;
  const same = kind === "same";
  const repeated = side === "before" && kind !== "removed";
  return (
    <div aria-hidden={repeated || undefined}
      className={cn("min-w-0 items-center border-l-2 px-2 font-sans", repeated ? "hidden lg:@2xl:flex" : "flex", same ? "border-transparent" : TONE[side].cell)}>
      {signOf(side, same)}
      <LockKeyhole aria-hidden className="mr-1.5 size-3 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{t(repeated ? "diff.hidden" : `diff.masked.${kind}`)}</span>
    </div>
  );
}

/** One side of a row. An unchanged row shows both sides only when they stand side by side. */
function Cell({ side, kind, segments, number }: { side: Side; kind: DiffKind; segments: DiffSegment[] | null; number?: number }) {
  const { t } = useI18n();
  if (!segments) return <Absent />;
  const same = kind === "same";
  const repeated = same && side === "before";
  const Word = side === "before" ? "del" : "ins";
  const meaning = kind === "changed" ? (side === "before" ? "diff.changedFrom" : "diff.changedTo")
    : side === "before" ? "diff.removed" : "diff.added";
  return (
    <div aria-hidden={repeated || undefined}
      className={cn("min-w-0 border-l-2 px-2", repeated ? "hidden lg:@2xl:flex" : "flex", same ? "border-transparent" : TONE[side].cell)}>
      {number !== undefined && <span className="w-[5ch] shrink-0 pr-[1ch] text-right text-foreground/70 select-none">{number}</span>}
      {signOf(side, same)}
      <span className="min-w-0 grow wrap-anywhere whitespace-pre-wrap">
        {!same && <span className="sr-only select-none">{t(meaning)} </span>}
        {number === undefined && segments.every(segment => segment.text === "")
          ? <span className="font-sans text-foreground/70 italic">{t("diff.empty")}</span>
          : segments.map((segment, index) => segment.changed
            ? <Word key={index} className={cn("rounded-[2px] font-semibold no-underline", TONE[side].word)}>{segment.text}</Word>
            : segment.text)}
      </span>
    </div>
  );
}
