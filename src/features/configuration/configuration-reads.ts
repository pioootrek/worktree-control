import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyReadFailure, type ReadFailure } from "@/features/projects/project-management-model";
import { configurationOperation, type ProjectReadCredential } from "@/features/projects/project-reads-client";
import type { AggregateProjectSnapshot } from "@/shared/contracts";
import { NO_TEST_ACTIVITY } from "@/features/verification/test-activity";
import type { ConfiguredSnapshot, PresetDiscovery, RegistrationConfiguration } from "./configuration-model";

/**
 * The installation dashboard's configuration reads (D3-6), part of its own refresh: no panel reads them again. For
 * each shown registration `config.read` gives the structure; `test_preset.list`, which discovers presets in every
 * worktree, runs only where `discover` asks (a new session, a worktree change, the user's own change), never for a
 * routine refresh such as a regained focus. Up to four registrations are read at once, but `config.read` is a large
 * request: it takes one of the page's two large slots at `low` priority (`large-request-gate.ts`), so at most two run
 * at once on the page and a metrics page or a dialog's own request goes first. `test_preset.list` is not large and
 * is not held back. Nothing here carries a literal value.
 */

type Outcome<T> = { ok: true; value: T } | { ok: false; failure: ReadFailure };

export interface RegistrationReads {
  /** Null when the structure was not read in this pass: the previous one stays. */
  configuration: Outcome<RegistrationConfiguration> | null;
  /** Null when discovery was not asked for this refresh: the previous discovery stays. */
  presets: Outcome<PresetDiscovery> | null;
}

const CONCURRENCY = 4;

export interface ConfigurationReadOptions {
  credential: ProjectReadCredential;
  tab: TabCoordination;
  signal: AbortSignal;
  /** Read `config.read`; a discovery pass after the cards were shown reads presets alone. */
  structure: boolean;
  discover: (registrationId: string) => boolean;
  /** A failure that ends the whole refresh (a refused credential, a cancellation): it rejects instead of being kept. */
  fatal: (cause: unknown) => boolean;
}

export async function readConfigurations(registrationIds: readonly string[], options: ConfigurationReadOptions): Promise<Map<string, RegistrationReads>> {
  const { credential, tab, signal, structure, discover, fatal } = options;
  const read = async <T>(run: () => Promise<T>): Promise<Outcome<T>> => {
    try { return { ok: true, value: await run() }; } catch (cause) {
      if (fatal(cause) || signal.aborted) throw cause;
      const failure = classifyReadFailure(cause);
      // A 401 is fatal for the caller; anything that still classifies as a lost session is not kept as data.
      if (failure === "session") throw cause;
      return { ok: false, failure };
    }
  };
  const results = new Map<string, RegistrationReads>();
  const queue = [...new Set(registrationIds)];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const registrationId = id;
      const configuration = structure
        ? await read(() => configurationOperation(credential, "config.read", { registrationId }, { signal, tab, priority: "low" }))
        : null;
      const presets = discover(registrationId)
        ? await read(() => configurationOperation(credential, "test_preset.list", { registrationId }, { signal, tab }))
        : null;
      results.set(registrationId, { configuration, presets });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return results;
}

/**
 * A snapshot with this refresh's reads, keeping the runs it or the previous snapshot carried. A refusal of access clears what was shown; any other failure keeps the last
 * value beside the failure, so it reads as stale; a discovery that was not asked for keeps the previous one.
 */
export function configure(snapshot: AggregateProjectSnapshot, previous: ConfiguredSnapshot | undefined, reads: RegistrationReads | undefined): ConfiguredSnapshot {
  const merge = <T>(outcome: Outcome<T> | null | undefined, value: T | null, failure: ReadFailure | null): [T | null, ReadFailure | null] => {
    if (outcome === null || outcome === undefined) return [value, failure];
    if (outcome.ok) return [outcome.value, null];
    return [outcome.failure === "access" ? null : value, outcome.failure];
  };
  const [configuration, configurationFailure] = merge(reads?.configuration ?? null, previous?.configuration ?? null, previous?.configurationFailure ?? null);
  const [presets, presetsFailure] = reads === undefined
    ? [previous?.presets ?? null, previous?.presetsFailure ?? null]
    : merge(reads.presets, previous?.presets ?? null, previous?.presetsFailure ?? null);
  // The runs come from their own reads (`test-run-reads.ts`): an aggregate refresh keeps the last ones.
  const tests = "tests" in snapshot ? (snapshot as ConfiguredSnapshot).tests : previous?.tests ?? NO_TEST_ACTIVITY;
  return { ...snapshot, configuration, configurationFailure, presets, presetsFailure, tests };
}
