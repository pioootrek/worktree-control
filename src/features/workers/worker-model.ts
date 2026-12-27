import type { VerdictTone } from "@/components/verdict";
import type { ReadFailure } from "@/features/projects/project-management-model";
import { remoteIdentifier } from "@/shared/contracts/remote-verification";
import { WORKER_MAX_PRESETS, type RemoteInput } from "@/shared/contracts/remote-operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";

/** The authentication mode, which decides whom a worker acts as. */
export type WorkerMode = "open" | "token" | "account";
export type RegisterInput = RemoteInput<"worker.register">;

// The state of a worker ----------------------------------------------------------

/**
 * `working`: takes work now; `silent`: could, but does not report; `waiting`: has never reported. The others cannot
 * work: `archived`: nobody can in an archived project; `role`: its account lacks the executor role here; `register`: it
 * was registered under another way of signing in; `blocked`: one of the last two, which this session is not told.
 */
export type Standing = "working" | "silent" | "waiting" | "archived" | "role" | "register" | "blocked";

/** What decides over the project's workers besides themselves. */
export interface WorkersPlace { mode: WorkerMode; archived: boolean }

export function standingOf({ ready, connected, lastContactAt, accountId }: ProjectWorker, { mode, archived }: WorkersPlace): Standing {
  if (archived) return "archived";
  if (ready) return connected ? "working" : lastContactAt === null ? "waiting" : "silent";
  if (accountId === undefined) return "blocked";
  return mode === "account" && accountId !== null ? "role" : "register";
}

export interface WorkersVerdict { tone: VerdictTone; text: "one" | "all" | "some" | "none"; working: number }

/** Whether a test can be sent away now. */
export function workersVerdict(workers: readonly ProjectWorker[], place: WorkersPlace): WorkersVerdict {
  const working = workers.filter(worker => standingOf(worker, place) === "working").length;
  if (working === 0) return { tone: "attention", text: "none", working };
  if (working < workers.length) return { tone: "attention", text: "some", working };
  return { tone: "good", text: working === 1 ? "one" : "all", working };
}

const FIRST_CONTACT_MS = 3_000;
const STEADY_MS = 15_000;
/** How long a first contact is worth asking for often. */
const EAGER_READS = 200;

/**
 * No event tells of a contact: how soon the workers are read again, `attempt` reads after the user did something. Only
 * the page that waits for one worker's first contact, `awaited`, asks often.
 */
export const nextReadIn = (workers: readonly ProjectWorker[], awaited: string | null, attempt: number): number =>
  (attempt < EAGER_READS && workers.some(({ workerId, ready, lastContactAt }) => workerId === awaited && ready && lastContactAt === null) ? FIRST_CONTACT_MS : STEADY_MS);

const RETRY_MS = 5_000, RETRY_MAX_MS = 60_000;
/** How soon a failed read is tried again, after `failures` in a row; null when only the user can change its outcome. */
export function rereadIn(failure: ReadFailure | null, failures: number): number | null {
  if (failure === "busy" || failure === "unavailable") return Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS);
  return failure === "failed" ? RETRY_MAX_MS : null;
}

// The form ----------------------------------------------------------------------

export interface WorkerDraft {
  name: string;
  workerId: string;
  /** The user chose the ID; until then it follows the name. */
  ownId: boolean;
  /** Ends every ID suggested in this form; empty for a worker that has its ID. */
  suffix: string;
  presetIds: string[];
  /** The agent account it signs in with; null while none is chosen and in the modes without accounts. */
  accountId: string | null;
}
export const newWorker = (suffix = randomSuffix()): WorkerDraft => ({ name: "", workerId: "", ownId: false, suffix, presetIds: [], accountId: null });

export const draftOf = ({ name, workerId, presetIds, accountId }: ProjectWorker, mode: WorkerMode): WorkerDraft =>
  ({ name, workerId, ownId: true, suffix: "", presetIds: [...presetIds], accountId: mode === "account" ? accountId ?? null : null });

const LETTERS: Readonly<Record<string, string>> = { ł: "l", đ: "d", ø: "o", ß: "ss", æ: "ae", œ: "oe" };
const SUGGESTED_LENGTH = 48;
const SUFFIX = "abcdefghijklmnopqrstuvwxyz0123456789";
export function randomSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), value => SUFFIX[value % SUFFIX.length]).join("");
}
/**
 * An ID made of the name, and of the form's suffix, because an ID belongs to one machine in the whole installation and
 * this page sees one project: an existing worker is joined only by its ID typed in. Empty while there is no name.
 */
export function suggestedId(name: string, suffix: string): string {
  if (name.trim() === "") return "";
  const base = name.toLowerCase().replace(/[łđøßæœ]/g, letter => LETTERS[letter]!).normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-").slice(0, SUGGESTED_LENGTH).replace(/^-+|-+$/g, "");
  return `${base === "" ? "worker" : base}-${suffix}`;
}

const NAME_MAX = 120;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
export const validPreset = (id: string): boolean => remoteIdentifier.safeParse(id).success;
const validAccount = (id: string): boolean => id.length > 0 && id.length <= 160;

export type WorkerProblem = "name" | "nameLong" | "nameControl" | "id" | "idTaken" | "presets" | "presetsMany" | "account";

/** What keeps the draft from being sent, in the order of the fields. `taken`: the IDs of the project's other workers. */
export function draftProblems({ name, workerId, presetIds, accountId }: WorkerDraft, mode: WorkerMode, taken: ReadonlySet<string>): WorkerProblem[] {
  const label = name.trim();
  const problems: WorkerProblem[] = [];
  if (label === "") problems.push("name");
  else if (label.length > NAME_MAX) problems.push("nameLong");
  else if (CONTROL.test(label)) problems.push("nameControl");
  if (!remoteIdentifier.safeParse(workerId).success) problems.push("id");
  else if (taken.has(workerId)) problems.push("idTaken");
  if (presetIds.length === 0) problems.push("presets");
  else if (presetIds.length > WORKER_MAX_PRESETS) problems.push("presetsMany");
  if (mode === "account" && (accountId === null || !validAccount(accountId))) problems.push("account");
  return problems;
}

export const draftInput = ({ name, workerId, presetIds, accountId }: WorkerDraft, projectId: string, mode: WorkerMode, replaceExecutor = false): RegisterInput => ({
  projectId, workerId, name: name.trim(), presetIds: [...presetIds],
  ...(mode === "account" && accountId !== null ? { accountId } : {}), ...(replaceExecutor ? { replaceExecutor: true } : {}),
});

/** Ends the worker's work for the project. A mode without accounts confirms the change of whom it acts as along with it. */
export const withdrawalInput = (worker: ProjectWorker, projectId: string, mode: WorkerMode): RegisterInput =>
  ({ ...draftInput(draftOf(worker, mode), projectId, mode, mode !== "account" && typeof worker.accountId === "string"), presetIds: [] });

/** An account mode can only withdraw what an account does: the operation has to name one. */
export const withdrawable = ({ accountId }: ProjectWorker, mode: WorkerMode): boolean => mode !== "account" || typeof accountId === "string";

const samePresets = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every(id => b.includes(id));
/** Whom the worker will act as differs from whom it is registered for, as far as the session is told. */
export const changesExecutor = ({ accountId: stored }: ProjectWorker, { accountId }: Pick<RegisterInput, "accountId">): boolean => stored !== undefined && stored !== (accountId ?? null);
export const changesNothing = (worker: ProjectWorker, input: RegisterInput): boolean =>
  worker.name === input.name && samePresets(worker.presetIds, input.presetIds) && !changesExecutor(worker, input);

/** Whether the list shows what a registration asked for, which settles one whose answer was lost. A revoked worker of the installation stands there as before, but not ready. */
export function showsRegistered(workers: readonly ProjectWorker[], input: RegisterInput): boolean {
  const worker = workers.find(({ workerId }) => workerId === input.workerId);
  const executor = input.accountId ?? null;
  return worker !== undefined && worker.name === input.name && samePresets(worker.presetIds, input.presetIds) && worker.accountId === executor && (executor !== null || worker.ready);
}

/**
 * What the other machine has to do: everything (`new`, and `first` once the list has shown that its ID is new too), one
 * more project (`joined`), its new token (`executor`), both of these (`taken`: an ID of somebody else's was taken over),
 * its new presets, a new token and new presets (`renewed`), or nothing (null).
 */
export type SetupReason = "new" | "first" | "joined" | "taken" | "presets" | "executor" | "renewed";
/**
 * What a new worker turns out to be once the list names it. One that has reported before existed already: its machine only
 * lacks this project.
 */
export const setupOnceListed = ({ lastContactAt }: ProjectWorker, reason: SetupReason | null): SetupReason | null => (reason !== "new" ? reason : lastContactAt === null ? "first" : "joined");
export function setupAfter(before: ProjectWorker | null, input: RegisterInput): SetupReason | null {
  if (before === null) return input.replaceExecutor === true ? "taken" : "new";
  const executor = changesExecutor(before, input), presets = !samePresets(before.presetIds, input.presetIds);
  if (!executor && !presets) return null;
  // One that never reported still has everything before it.
  if (before.lastContactAt === null) return "first";
  return executor ? presets ? "renewed" : "executor" : "presets";
}

/** What the presets field offers: everything the page knows, by name. */
export const presetOffers = (known: readonly string[], workers: readonly ProjectWorker[], chosen: readonly string[]): string[] =>
  [...new Set([...known.filter(validPreset), ...workers.flatMap(({ presetIds }) => presetIds), ...chosen])].sort((a, b) => a.localeCompare(b, "en"));

// The configuration of the other machine --------------------------------------------

/** What only the person at the other machine knows; the slash belongs to the path that takes the place of the word. */
export const BLANKS = ["CONTROLLER_ADDRESS", "/TOKEN_FILE", "/WORKSPACE_DIRECTORY", "LOCAL_PROJECT_ID", "/CLONE_DIRECTORY"] as const;
/** The same for a project with dependencies. */
export const DEPENDENCY_BLANKS = ["/NODE_PROGRAM", "NODE_VERSION", "/PNPM_PROGRAM", "PNPM_VERSION"] as const;
export type Blank = (typeof BLANKS)[number] | (typeof DEPENDENCY_BLANKS)[number];
/** The same in the commands, where the words above them explain it. */
const COMMAND_BLANKS = ["/CONFIGURATION_FILE", "COMMIT_SHA"] as const;

type Configured = Pick<ProjectWorker, "workerId" | "presetIds">;
const mapping = ({ presetIds }: Configured, projectId: string) => ({ projectId, localProjectId: "LOCAL_PROJECT_ID", sourceCachePath: "/CLONE_DIRECTORY", sourceRemote: "origin", presetIds });
/** What a machine that already has a configuration adds to its `mappings`. */
export const workerMapping = (worker: Configured, projectId: string): string => JSON.stringify(mapping(worker, projectId), null, 2);
/** The file the worker starts with (`remoteVerificationConfigSchema`). An open installation gives it no token file. */
export const workerConfiguration = (worker: Configured, projectId: string, mode: WorkerMode): string => JSON.stringify({
  version: 1,
  worker: {
    workerId: worker.workerId, origin: "https://CONTROLLER_ADDRESS", ...(mode === "open" ? {} : { tokenFile: "/TOKEN_FILE" }), workspaceRoot: "/WORKSPACE_DIRECTORY",
    mappings: [mapping(worker, projectId)],
  },
}, null, 2);

/** What a change of the presets puts into the worker's entry for the project. */
export const workerPresets = ({ presetIds }: Configured): string => `"presetIds": ${JSON.stringify(presetIds, null, 2)}`;

/**
 * What the worker's entry for a project with dependencies needs besides (`remoteDependencySetupSchema`): without it the
 * worker refuses to prepare one. It starts with the policy that runs no script of a package.
 */
export const workerDependencies = `"dependencySetup": ${JSON.stringify({
  kind: "pnpm", nodeExecutable: "/NODE_PROGRAM", nodeVersion: "NODE_VERSION", pnpmEntryPoint: "/PNPM_PROGRAM", pnpmVersion: "PNPM_VERSION", scripts: "ignore",
}, null, 2)}`;

const MARKED: readonly string[] = [...BLANKS, ...DEPENDENCY_BLANKS, ...COMMAND_BLANKS];
/** `text` in pieces, each blank on its own so that the page can mark it. */
export const withBlanks = (text: string): { text: string; blank: boolean }[] =>
  text.split(new RegExp(`(${MARKED.join("|")})`)).filter(Boolean).map(piece => ({ text: piece, blank: MARKED.includes(piece) }));
