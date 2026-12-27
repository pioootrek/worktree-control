import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { remoteDependencySetupSchema, type RemoteDependencySetupPolicy } from "@/server/modules/remote-verification";
import type { RemoteFailureCode } from "@/shared/contracts/remote-setup-failures";
import { directoryFaults, linuxRecoveryIdentity, overlap, within, type DirectoryFault, type LinuxRecoveryIdentity } from "./remote-worker-recovery";

/** What to change: a command for this machine, or the value to write in the configuration file. */
export type WorkerCorrection = { command: string } | { use: string };
/** For this machine's terminal and log only: a path never goes to the broker, the code does. */
export interface WorkerSetupProblem {
  code: RemoteFailureCode;
  /** The project of the configuration that cannot be tested, or null when none can. */
  projectId: string | null;
  path: string | null;
  correction: WorkerCorrection | null;
}
export interface WorkerSetupMapping {
  projectId: string; localProjectId: string; sourceCachePath: string; dependencySetup?: RemoteDependencySetupPolicy;
}
export interface WorkerSetupInput {
  workspaceRoot: string;
  mappings: readonly WorkerSetupMapping[];
  projects: readonly { id: string; repositoryPath: string }[];
  databasePath: string;
  identity?: () => LinuxRecoveryIdentity;
}
type Found = Omit<WorkerSetupProblem, "projectId">;

const quoted = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const command = (text: string) => ({ command: text });
function reachable(path: string): boolean {
  try { realpathSync(path); return true; } catch { return false; }
}

/** Names what `safePath` would refuse, and one command for all parts that others can change. */
function directoryProblems(path: string, unsafe: RemoteFailureCode, optional = false): Found[] {
  const faults = [...directoryFaults(path, optional)], found: Found[] = [];
  const place = faults.find(({ kind }) => ["form", "link", "not_directory", "unreadable"].includes(kind));
  if (place) found.push({ code: unsafe === "worker_workspace_unsafe" ? "workspace_root_invalid" : unsafe, path: place.path, correction: placeCorrection(path, place) });
  const writable = faults.filter(({ kind }) => kind === "writable");
  if (writable.length) {
    const change = (parts: DirectoryFault[], prefix: string) => parts.length ? [`${prefix}chmod go-w ${parts.map(part => quoted(part.path)).join(" ")}`] : [];
    found.push({ code: unsafe, path: writable[0]!.path,
      correction: command([...change(writable.filter(part => part.owned), ""), ...change(writable.filter(part => !part.owned), "sudo ")].join(" && ")) });
  }
  if (faults.some(({ kind }) => kind === "owner")) found.push({ code: unsafe, path, correction: command(`sudo chown -R ${process.getuid?.() ?? "USER"} ${quoted(path)}`) });
  return found;
}
function placeCorrection(path: string, fault: DirectoryFault): WorkerCorrection | null {
  if (fault.kind === "form") return { use: resolve(path) };
  // The real path of a missing directory below a link is the real path of the part that exists.
  if (fault.kind === "link" && reachable(fault.path)) return { use: join(realpathSync(fault.path), path.slice(fault.path.length)) };
  return null;
}

function workspaceProblems(root: string): Found[] {
  const found = directoryProblems(root, "worker_workspace_unsafe", true);
  if (found.length) return found;
  let existing = root;
  while (!reachable(existing) && existing !== dirname(existing)) existing = dirname(existing);
  try { accessSync(existing, constants.W_OK | constants.X_OK); return []; }
  catch { return [{ code: "workspace_root_invalid", path: root, correction: command(`sudo install -d -m 700 -o ${process.getuid?.() ?? "USER"} ${quoted(root)}`) }]; }
}

function cloneProblems(path: string, input: WorkerSetupInput): Found[] {
  const clone = command(`(umask 022 && git clone REPOSITORY_ADDRESS ${quoted(path)})`);
  // Its place is judged before a clone is offered there: a missing one would only be refused after it was made.
  const cache = placeOf(path);
  for (const { repositoryPath } of input.projects) {
    const repository = resolve(repositoryPath);
    const places = [repository, ...(reachable(repository) ? [realpathSync(repository)] : [])];
    if (within(repository, resolve(path)) || places.some(place => within(place, cache))) return [{ code: "independent_source_cache_required", path, correction: null }];
  }
  if (overlap(input.workspaceRoot, cache)) return [{ code: "worker_paths_overlap", path, correction: null }];
  try {
    // A linked worktree has a .git file, and its objects belong to somebody's checkout.
    if (!lstatSync(join(cache, ".git")).isDirectory()) return [{ code: "independent_source_cache_required", path, correction: null }];
  } catch { return [{ code: "worker_clone_missing", path, correction: clone }]; }
  return directoryProblems(cache, "worker_clone_unsafe");
}
/** Where a path leads after links, also when its last parts do not exist yet. */
function placeOf(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!reachable(existing) && existing !== dirname(existing)) existing = dirname(existing);
  return join(realpathSync(existing), absolute.slice(existing.length));
}

function projectProblems(mapping: WorkerSetupMapping, input: WorkerSetupInput): Found[] {
  const project = input.projects.find(({ id }) => id === mapping.localProjectId);
  if (!project) return [{ code: "worker_project_unknown", path: null, correction: command("worktree-control projects list") }];
  return reachable(project.repositoryPath) ? [] : [{ code: "worker_project_missing", path: project.repositoryPath, correction: null }];
}

/** Everything a test needs of this machine's directories and records. Creates and changes nothing. */
export function workerPathProblems(input: WorkerSetupInput): WorkerSetupProblem[] {
  const shared: Found[] = [];
  try { (input.identity ?? linuxRecoveryIdentity)(); }
  catch (error) {
    shared.push({ code: "worker_identity_unavailable", path: "/etc/machine-id",
      correction: (error as NodeJS.ErrnoException).code === "ENOENT" ? command("sudo systemd-machine-id-setup") : null });
  }
  let data = input.databasePath;
  try { data = realpathSync(data); } catch { /* the controller has just opened it; the check below names a missing directory */ }
  shared.push(...directoryProblems(dirname(data), "worker_data_unsafe"), ...workspaceProblems(input.workspaceRoot));
  return [
    ...shared.map(problem => ({ ...problem, projectId: null })),
    ...input.mappings.flatMap(mapping => [...projectProblems(mapping, input), ...cloneProblems(mapping.sourceCachePath, input)]
      .map(problem => ({ ...problem, projectId: mapping.projectId }))),
  ];
}

/** Why the token file was refused, as far as its place and rights show; its content is never looked at here. */
export function tokenFileProblem(path: string): WorkerSetupProblem {
  const problem = (correction: WorkerCorrection | null): WorkerSetupProblem => ({ code: "worker_token_unsafe", projectId: null, path, correction });
  try {
    const stat = lstatSync(path), user = process.getuid?.();
    if (!stat.isFile()) return problem(null);
    const own = user === undefined || stat.uid === user;
    if (own && !(stat.mode & 0o077)) return problem(null);
    return problem(command(own ? `chmod 600 ${quoted(path)}` : `sudo chown ${user} ${quoted(path)} && chmod 600 ${quoted(path)}`));
  } catch { return problem(null); }
}

/** A regular file, after links, that this account may use and that not everybody may change. Null when it is none. */
export function trustedToolFile(path: string, access: number): string | null {
  try {
    const file = realpathSync(path), stat = lstatSync(file);
    if (!stat.isFile() || stat.mode & 0o002) return null;
    accessSync(file, access);
    return file;
  } catch { return null; }
}
/** Node is started itself. pnpm's file is only read by that Node, so it does not have to be executable. */
export const NODE_ACCESS = constants.X_OK, PNPM_ACCESS = constants.R_OK;

/** Into the directory the configured file is in, so the configuration stays right; a file from elsewhere has none to name. */
function pnpmInstall(entryPoint: string, version: string): WorkerCorrection {
  const prefix = /^(.+)\/node_modules\/pnpm\/bin\/pnpm\.[cm]js$/.exec(entryPoint)?.[1];
  return command(`(umask 022 && npm install --prefix ${prefix ? quoted(prefix) : "/PNPM_DIRECTORY"} pnpm@${version})`);
}

/** Runs the two configured tools for their version, outside every repository and without this process's environment. */
function toolProblems({ nodeExecutable, nodeVersion, pnpmEntryPoint, pnpmVersion }: RemoteDependencySetupPolicy): Found[] {
  const node = trustedToolFile(nodeExecutable, NODE_ACCESS), pnpm = trustedToolFile(pnpmEntryPoint, PNPM_ACCESS), found: Found[] = [];
  const version = (args: string[]) => {
    const { status, stdout } = spawnSync(node!, args, { cwd: "/", encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/nonexistent" } as unknown as NodeJS.ProcessEnv });
    return status === 0 ? stdout.trim() : null;
  };
  if (!node) found.push({ code: "worker_node_unavailable", path: nodeExecutable, correction: { use: process.execPath } });
  if (!pnpm) found.push({ code: "worker_pnpm_unavailable", path: pnpmEntryPoint, correction: pnpmInstall(pnpmEntryPoint, pnpmVersion) });
  if (!node) return found;
  const nodeFound = version(["--version"])?.replace(/^v/, "") ?? null;
  if (nodeFound === null) return [...found, { code: "worker_node_unavailable", path: nodeExecutable, correction: { use: process.execPath } }];
  // A version the configuration does not accept is no correction. This process runs on one that it does.
  const accepted = remoteDependencySetupSchema.shape.nodeVersion.safeParse(nodeFound).success;
  if (nodeFound !== nodeVersion) found.push({ code: "worker_node_mismatch", path: nodeExecutable, correction: { use: accepted ? nodeFound : process.execPath } });
  if (!pnpm) return found;
  const pnpmFound = version([pnpm, "--version"]);
  if (pnpmFound === null) found.push({ code: "worker_pnpm_unavailable", path: pnpmEntryPoint, correction: null });
  else if (pnpmFound !== pnpmVersion) found.push({ code: "worker_pnpm_mismatch", path: pnpmEntryPoint, correction: pnpmInstall(pnpmEntryPoint, pnpmVersion) });
  return found;
}

/** The whole configuration of a worker, before its first request to the broker. */
export function workerSetupProblems(input: WorkerSetupInput): WorkerSetupProblem[] {
  return [
    ...workerPathProblems(input),
    ...input.mappings.flatMap(({ projectId, dependencySetup }) => dependencySetup && process.platform === "linux"
      ? toolProblems(dependencySetup).map(problem => ({ ...problem, projectId })) : []),
  ];
}
/** Whether no configured project can be tested at all. */
export function nothingRuns(problems: readonly WorkerSetupProblem[], mappings: readonly WorkerSetupMapping[]): boolean {
  return problems.some(({ projectId }) => projectId === null) || mappings.every(mapping => problems.some(({ projectId }) => projectId === mapping.projectId));
}
