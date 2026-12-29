import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { KnowledgeError, type HubImportMapping } from "@/server/modules/knowledge";
import { readsBack } from "./stored-text";

/**
 * What a new Hub import may write.
 *
 * The importer derives every record ID from the target project ID, the source
 * ID and the source path, and writes most of them with an upsert keyed by that
 * ID alone. Two things can therefore go wrong, and both are refused here:
 *
 * - The source was imported before the project's ID changed. Its records keep
 *   IDs derived from the old one, so a new import would publish them a second
 *   time. Such a source has a row in `knowledge_import_origins` (step 64),
 *   also when no record or batch of it is left.
 * - A derived ID already names a record of another project or source. The hash
 *   input joins its parts with U+0000, which old project IDs and source IDs may
 *   contain, so different parts can give one ID.
 *
 * Everything here reads only. A published batch is replayed without any of
 * these checks. IDs are compared as whole stored values, U+0000 included.
 */

/** The step that creates `knowledge_import_origins`. From it on the table is read as it is, so a damaged schema never passes for an older one. */
const IMPORT_ORIGIN_STEP = 64;
/** The most UTF-16 units of a stored source ID and old project ID. */
const ID_UNITS = 160;
/** Items and IDs per statement. */
const BATCH_ROWS = 100;

const digest = (parts: readonly string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
/** The ID of the record of `kind` that an import writes for one source path. */
export const hubImportRecordId = (projectId: string, sourceId: string, sourcePath: string, kind: string) => digest([projectId, sourceId, sourcePath, kind]);
/** The ID of an imported `relates_to` relation; the same for both directions. */
export const hubImportRelatesToId = (projectId: string, sourceId: string, source: string, target: string) => digest([projectId, sourceId, "relates_to", ...[source, target].sort()]);
/** The ID of an imported `derived_from` relation from a follow-up to the completed task. */
export const hubImportFollowupId = (projectId: string, sourceId: string, followup: string, completed: string) => digest([projectId, sourceId, "followup", followup, completed]);

/** The part of a mapping that decides which records an import writes, without its payload. */
export interface HubImportItem {
  readonly sourcePath: string;
  readonly targetKind: HubImportMapping["targetKind"];
  readonly legacyId: string | null;
  /** The completed task a completion names. */
  readonly itemId: string | null;
  /** The legacy IDs a task is related to, or the follow-ups of a completion. */
  readonly links: readonly string[];
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

export function hubImportItem(mapping: HubImportMapping): HubImportItem {
  const { sourcePath, targetKind, legacyId } = mapping, payload = record(mapping.originalPayload);
  return {
    sourcePath, targetKind, legacyId,
    itemId: targetKind === "task_completion" && typeof payload.item_id === "string" ? payload.item_id : null,
    links: targetKind === "task" ? strings(record(payload.links).related_ids) : targetKind === "task_completion" ? strings(payload.followup_ids) : [],
  };
}

/** The tables, besides the source rows, that an import writes for each kind of target, with the kind in the record's ID. */
const RECORDS: Readonly<Record<string, ReadonlyArray<readonly [table: string, kind: string]>>> = {
  // The thread of a task's historical comments derives from the task's path.
  task: [["knowledge_tasks", "task"], ["knowledge_threads", "thread"]],
  task_completion: [["knowledge_tasks", "task"]],
  memory: [["knowledge_memories", "memory"]],
  historical_comment: [["knowledge_replies", "reply"]],
  attachment: [["knowledge_attachments", "attachment"]],
};

/** A task that an earlier import of the source wrote and a completion of this plan names, with the revision its source row recorded. */
export interface HubImportEarlierTask {
  readonly id: string;
  readonly revision: number | null;
}

interface ExpectedRelation {
  readonly id: string;
  readonly type: "relates_to" | "derived_from";
  readonly source: string;
  readonly targetKind: "task" | "thread";
  readonly target: string;
}

const marks = (size: number) => Array.from({ length: size }, () => "?").join(",");
function* batches<T>(rows: readonly T[]): Generator<readonly T[]> { for (let start = 0; start < rows.length; start += BATCH_ROWS) yield rows.slice(start, start + BATCH_ROWS); }

const sourceRefused = () => new KnowledgeError("revision_conflict", "This source was imported before the project's ID changed; a new import of it would duplicate its records. Nothing was changed.");
const ownershipRefused = () => new KnowledgeError("revision_conflict", "The import would write a record that belongs to another project or import source, or whose origin is not proven. Nothing was changed.");

export class HubImportOwnershipQueries {
  constructor(private readonly database: Database.Database) {}

  /** Refuses a new import of a source that has an import origin in the project, or whose record IDs are those of another origin. */
  assertSource(projectId: string, sourceId: string): void {
    if (!this.database.prepare("SELECT 1 FROM schema_migrations WHERE version >= ? LIMIT 1").get(IMPORT_ORIGIN_STEP)) return;
    if (this.database.prepare("SELECT 1 FROM knowledge_import_origins WHERE project_id=? AND source_id=?").get(projectId, sourceId)) throw sourceRefused();
    // Every pair of an old project ID and a source ID that gives the same hash input as this one: at most one per U+0000 within the ID limits.
    const input = `${projectId}\0${sourceId}`, pairs: string[] = [];
    for (let at = input.indexOf("\0"); at !== -1 && at <= ID_UNITS; at = input.indexOf("\0", at + 1)) {
      if (input.length - at - 1 <= ID_UNITS) pairs.push(input.slice(0, at), input.slice(at + 1));
    }
    if (pairs.length && this.database.prepare(`SELECT 1 FROM knowledge_import_origins WHERE (derivation_project_id,source_id) IN (VALUES ${Array.from({ length: pairs.length / 2 }, () => "(?,?)").join(",")}) LIMIT 1`).get(...pairs)) throw ownershipRefused();
  }

  /** {@link assertSource} for a stored batch. Refuses one whose project or source ID does not read back exactly, because IDs derived from it would name other parts. */
  assertBatch(batchId: string): void {
    const row = this.database.prepare("SELECT target_project_id,CAST(target_project_id AS BLOB) project_bytes,source_id,CAST(source_id AS BLOB) source_bytes FROM knowledge_import_batches WHERE id=?")
      .get(batchId) as { target_project_id: string; project_bytes: unknown; source_id: string; source_bytes: unknown } | undefined;
    if (!row) return;
    if (!readsBack(row.target_project_id, row.project_bytes) || !readsBack(row.source_id, row.source_bytes)) throw ownershipRefused();
    this.assertSource(row.target_project_id, row.source_id);
  }

  /**
   * Refuses when a record these items would write exists and is not this
   * source's own: each existing record must be in the project and have the
   * source row that the same import wrote with it, and each existing source row
   * must name exactly this project, source and path. The items may be a part
   * of a plan; relations between tasks need the whole one ({@link assertPlan}).
   */
  assertRecords(projectId: string, sourceId: string, items: readonly HubImportItem[]): void {
    for (const batch of batches(items)) {
      const paths = new Map(batch.map(item => [hubImportRecordId(projectId, sourceId, item.sourcePath, "source"), item.sourcePath]));
      const owned = new Set<string>();
      for (const row of this.database.prepare(`SELECT id,(project_id=? AND source_id=?) own,CAST(source_path AS BLOB) path FROM knowledge_import_sources WHERE id IN (${marks(paths.size)})`)
        .all(projectId, sourceId, ...paths.keys()) as Array<{ id: string; own: number; path: unknown }>) {
        if (row.own !== 1 || !readsBack(paths.get(row.id), row.path)) throw ownershipRefused();
        owned.add(row.id);
      }
      // A row of this source and path under another ID: its record would be published a second time.
      for (const row of this.database.prepare(`SELECT id FROM knowledge_import_sources WHERE project_id=? AND source_id=? AND source_path IN (${marks(batch.length)})`)
        .all(projectId, sourceId, ...batch.map(item => item.sourcePath)) as Array<{ id: string }>) if (!paths.has(row.id)) throw ownershipRefused();

      const tables = new Map<string, Map<string, string>>(), relations: ExpectedRelation[] = [];
      for (const item of batch) {
        const id = (kind: string) => hubImportRecordId(projectId, sourceId, item.sourcePath, kind);
        for (const [table, kind] of RECORDS[item.targetKind ?? ""] ?? []) {
          const owners = tables.get(table) ?? new Map<string, string>();
          tables.set(table, owners.set(id(kind), id("source")));
        }
        if (item.targetKind === "task") relations.push({ id: id("task-thread"), type: "derived_from", source: id("task"), targetKind: "thread", target: id("thread") });
      }
      for (const [table, owners] of tables) {
        for (const row of this.database.prepare(`SELECT id,project_id=? own FROM ${table} WHERE id IN (${marks(owners.size)})`).all(projectId, ...owners.keys()) as Array<{ id: string; own: number }>) {
          if (row.own !== 1 || !owned.has(owners.get(row.id)!)) throw ownershipRefused();
        }
      }
      this.assertRelations(projectId, relations);
    }
  }

  /**
   * {@link assertRecords} for all items of a plan, and the same for the earlier
   * tasks its completions name and the relations between tasks that its
   * publication would write. Returns those earlier tasks by the `item_id` that
   * names them. Publication must use them as they are: it changes source rows
   * as it writes, so a second lookup could find another task.
   */
  assertPlan(projectId: string, sourceId: string, items: readonly HubImportItem[]): ReadonlyMap<string, HubImportEarlierTask> {
    this.assertRecords(projectId, sourceId, items);
    const { targets, earlier } = this.taskTargets(projectId, sourceId, items);
    let pending: ExpectedRelation[] = [];
    for (const relation of this.taskRelations(projectId, sourceId, items, targets)) {
      pending.push(relation);
      if (pending.length === BATCH_ROWS) { this.assertRelations(projectId, pending); pending = []; }
    }
    this.assertRelations(projectId, pending);
    return earlier;
  }

  /** The task each legacy ID names, resolved in the order `publishHubImport` resolves them, and the earlier tasks among them. */
  private taskTargets(projectId: string, sourceId: string, items: readonly HubImportItem[]) {
    const targets = new Map<string, string>(), earlier = new Map<string, HubImportEarlierTask>(), sources: HubImportItem[] = [];
    for (const item of items) if (item.targetKind === "task" && item.legacyId) targets.set(item.legacyId, hubImportRecordId(projectId, sourceId, item.sourcePath, "task"));
    const stored = this.database.prepare(`SELECT id,source_path path,target_id target,target_revision revision,
      EXISTS (SELECT 1 FROM knowledge_tasks task WHERE task.id=source.target_id AND task.project_id=source.project_id) present
      FROM knowledge_import_sources source WHERE project_id=? AND source_id=? AND legacy_id=? AND target_kind='task' LIMIT 2`);
    for (const item of items) {
      if (item.targetKind !== "task_completion") continue;
      let target = item.itemId ? targets.get(item.itemId) : undefined;
      if (!target && item.itemId) {
        const rows = stored.all(projectId, sourceId, item.itemId) as Array<{ id: string; path: unknown; target: string | null; revision: number | null; present: number }>;
        if (rows.length) {
          // A project transfer stores source rows as its bundle gives them, so the row's own word for its task is no proof: both IDs must derive from its path.
          // U+0000 is in no path of a Git tree, and with it the IDs could be those of another source.
          const { id, path, target: task, revision, present } = rows[0]!;
          if (rows.length > 1 || typeof path !== "string" || path.includes("\0") || present !== 1
            || id !== hubImportRecordId(projectId, sourceId, path, "source") || task !== hubImportRecordId(projectId, sourceId, path, "task")) throw ownershipRefused();
          target = task;
          earlier.set(item.itemId, { id: task, revision });
          sources.push({ sourcePath: path, targetKind: null, legacyId: null, itemId: null, links: [] });
        }
      }
      target ||= hubImportRecordId(projectId, sourceId, item.sourcePath, "task");
      if (item.legacyId) targets.set(item.legacyId, target);
      if (item.itemId) targets.set(item.itemId, target);
    }
    // The bytes of each path, and no second row of it under another ID.
    this.assertRecords(projectId, sourceId, sources);
    return { targets, earlier };
  }

  /** The relations between tasks that the publication of these items would write, with `targets` from {@link taskTargets}. */
  private *taskRelations(projectId: string, sourceId: string, items: readonly HubImportItem[], targets: ReadonlyMap<string, string>): Generator<ExpectedRelation> {
    for (const item of items) {
      const own = item.legacyId ? targets.get(item.legacyId) : undefined;
      if (!own) continue;
      for (const link of item.links) {
        const other = targets.get(link);
        if (!other || other === own) continue;
        if (item.targetKind === "task") yield { id: hubImportRelatesToId(projectId, sourceId, own, other), type: "relates_to", source: own, targetKind: "task", target: other };
        else yield { id: hubImportFollowupId(projectId, sourceId, other, own), type: "derived_from", source: other, targetKind: "task", target: own };
      }
    }
  }

  /** Publication keeps an existing relation as it is, so one under an expected ID must be that relation in this project. */
  private assertRelations(projectId: string, relations: readonly ExpectedRelation[]): void {
    if (!relations.length) return;
    const expected = new Map(relations.map(relation => [relation.id, relation]));
    for (const row of this.database.prepare(`SELECT id,project_id=? own,type,source_kind,source_id,target_kind,target_id FROM knowledge_relations WHERE id IN (${marks(expected.size)})`)
      .all(projectId, ...expected.keys()) as Array<{ id: string; own: number; type: string; source_kind: string; source_id: string; target_kind: string; target_id: string }>) {
      const { type, source, targetKind, target } = expected.get(row.id)!;
      const same = row.source_id === source && row.target_id === target;
      // Both directions of `relates_to` share an ID; the first one written stays.
      const reversed = type === "relates_to" && row.source_id === target && row.target_id === source;
      if (row.own !== 1 || row.type !== type || row.source_kind !== "task" || row.target_kind !== targetKind || !(same || reversed)) throw ownershipRefused();
    }
  }
}
