import { directAdmission, idleWithCompletion, type DatabaseAdmission } from "./database-admission";
import { NO_SERVER_MESSAGE } from "./launch-command";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";

import type { Project, RuntimeFailure, RuntimeResourceMetrics, RuntimeSnapshot } from "@/shared/contracts";
import { type LogWriter, nullLogWriter } from "./log-writer";
import { defaultProcessResourceSampler, type ProcessResourceSampler, type RawResourceSample } from "./resource-monitor";
import { inheritedRuntimeEnvironment } from "./runtime-environment";
import { portInUseFailure, processExitFailure, spawnFailure, timeoutFailure } from "./runtime-failure";

import { OwnedProcessGroup } from "./owned-process-group";

const MAX_LOG_LINES = 400;
const DEFAULT_SAMPLE_INTERVAL_MS = 5_000;
const DEFAULT_MAX_HISTORY_POINTS = 60;

type RuntimeEntry = RuntimeSnapshot & {
  child: ChildProcess | null;
  group: OwnedProcessGroup | null;
  cleanup: Promise<void> | null;
  projectId: string;
  resourceTimer: NodeJS.Timeout | null;
  previousResourceSample: RawResourceSample | null;
};

export type RuntimeStatusSummary = Pick<RuntimeSnapshot, "phase" | "worktreePath" | "startedAt"> & {
  failureCode: string | null;
  /** Technical details of a classified failure, unredacted. */
  failureDetails?: string | null;
  /** True while the manager still owns a process group or is confirming its cleanup. */
  ownsProcess: boolean;
};

export interface ProcessManagerOptions {
  /** Process readiness and teardown wait without holding database admission. */
  admission?: Pick<DatabaseAdmission, "idle">;
  resourceSampler?: ProcessResourceSampler;
  resourceSampleIntervalMs?: number;
  maxResourceHistoryPoints?: number;
  memoryWarningThresholdBytes?: number | null;
}

function emptyResources(status: RuntimeResourceMetrics["status"] = "idle", warningThresholdBytes: number | null = null): RuntimeResourceMetrics {
  return {
    status,
    currentRssBytes: null,
    peakRssBytes: null,
    cpuPercent: null,
    processCount: null,
    sampledAt: null,
    sampleAgeSeconds: null,
    warningThresholdBytes,
    history: [],
  };
}

function emptyRuntime(projectId = "unknown"): RuntimeEntry {
  return {
    projectId,
    phase: "stopped",
    pid: null,
    worktreePath: null,
    startedAt: null,
    error: null,
    failure: null,
    logs: [],
    resources: emptyResources(),
    child: null,
    group: null,
    cleanup: null,
    resourceTimer: null,
    previousResourceSample: null,
  };
}

function localAddresses(): string[] {
  const addresses = new Set(["127.0.0.1", "::1"]);
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const address of interfaces ?? []) addresses.add(address.address);
  }
  return [...addresses];
}

/** Port probe timeout per address. */
const PORT_PROBE_TIMEOUT_MS = 250;

async function isAddressOpen(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (open: boolean) => { socket.destroy(); signal?.removeEventListener("abort", abort); resolve(open); };
    const abort = () => done(false);
    signal?.addEventListener("abort", abort, { once: true });
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/**
 * Whether anything accepts connections on `port` on a local address: the
 * probe the manager runs immediately before a spawn, shared with the runtime
 * effects' preflight before their commit point (D3-5). An occupied port
 * never proves ownership. Bounded by one 250 ms timeout per address; an
 * aborted signal answers `false` at once (the caller reports the abort).
 */
export async function localPortInUse(port: number, signal?: AbortSignal): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new TypeError("A port probe needs a TCP port.");
  if (signal?.aborted) return false;
  return isPortOpen(port, signal);
}

/** The manager's own check before a spawn and in readiness, unchanged: no validation, no signal. */
async function isPortOpen(port: number, signal?: AbortSignal): Promise<boolean> {
  const results = await Promise.all(localAddresses().map((host) => isAddressOpen(host, port, signal)));
  return results.some(Boolean);
}

/** `logs`: only the server's own output grew; `runtime`: anything else, perhaps with a line of its own. */
export type RuntimeChange = "runtime" | "logs";

export class ProcessManager {
  private closing = false;
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly onChange: (projectId: string, change: RuntimeChange) => void;
  private readonly logs: LogWriter;
  private readonly resourceSampler: ProcessResourceSampler;
  private readonly resourceSampleIntervalMs: number;
  private readonly maxResourceHistoryPoints: number;
  private readonly memoryWarningThresholdBytes: number | null;
  private readonly admission: Pick<DatabaseAdmission, "idle">;

  constructor(onChange: (projectId: string, change: RuntimeChange) => void = () => undefined, logs: LogWriter = nullLogWriter, options: ProcessManagerOptions = {}) {
    this.onChange = onChange;
    this.logs = logs;
    this.resourceSampler = options.resourceSampler ?? defaultProcessResourceSampler();
    this.resourceSampleIntervalMs = options.resourceSampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
    this.maxResourceHistoryPoints = options.maxResourceHistoryPoints ?? DEFAULT_MAX_HISTORY_POINTS;
    this.memoryWarningThresholdBytes = options.memoryWarningThresholdBytes ?? null;
    this.admission = options.admission ?? directAdmission;
  }

  snapshot(projectId: string): RuntimeSnapshot {
    const runtime = this.runtimes.get(projectId) ?? emptyRuntime();
    return {
      phase: runtime.phase,
      pid: runtime.pid,
      worktreePath: runtime.worktreePath,
      startedAt: runtime.startedAt,
      error: runtime.error,
      failure: runtime.failure,
      logs: [...runtime.logs],
      resources: {
        ...runtime.resources,
        sampleAgeSeconds: runtime.resources.sampledAt
          ? Math.max(0, Math.round((Date.now() - new Date(runtime.resources.sampledAt).getTime()) / 1_000))
          : null,
        history: [...runtime.resources.history],
      },
    };
  }

  statusSummary(projectId: string): RuntimeStatusSummary {
    const runtime = this.runtimes.get(projectId) ?? emptyRuntime();
    return {
      phase: runtime.phase,
      worktreePath: runtime.worktreePath,
      startedAt: runtime.startedAt,
      failureCode: runtime.failure?.code ?? (runtime.error ? "runtime_error" : null),
      failureDetails: runtime.failure?.technicalDetails ?? null,
      ownsProcess: Boolean(runtime.group || runtime.cleanup),
    };
  }

  async start(project: Project, worktreePath: string, beforeSpawn?: () => void): Promise<void> {
    if (project.launchPreset === "none") throw new Error(NO_SERVER_MESSAGE);
    this.assertStartAdmission();
    const current = this.runtimes.get(project.id) ?? emptyRuntime(project.id);
    if (current.group || current.cleanup) throw new Error("Serwer projektu już działa.");
    if (await this.admission.idle(() => isPortOpen(project.port))) {
      const runtime = { ...emptyRuntime(project.id), worktreePath, startedAt: new Date().toISOString() };
      this.runtimes.set(project.id, runtime);
      const failure = portInUseFailure(project);
      this.markFailed(runtime, failure);
      throw new Error(failure.message);
    }
    this.assertStartAdmission();
    beforeSpawn?.();
    this.assertStartAdmission();

    const runtime: RuntimeEntry = {
      ...emptyRuntime(project.id),
      phase: "starting",
      worktreePath,
      startedAt: new Date().toISOString(),
    };
    this.runtimes.set(project.id, runtime);
    this.append(runtime, `$ ${project.executable} ${project.args.join(" ")}`);

    const child = spawn(project.executable, project.args, {
      cwd: worktreePath,
      env: {
        ...inheritedRuntimeEnvironment(),
        ...project.environment,
        PORT: String(project.port),
        NODE_ENV: "development",
      },
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    runtime.child = child;
    runtime.group = new OwnedProcessGroup(child);
    runtime.pid = child.pid ?? null;
    runtime.resources = emptyResources(this.resourceSampler.supported ? "unavailable" : "unsupported", this.memoryWarningThresholdBytes);
    if (runtime.pid) this.startResourceMonitoring(runtime);
    child.stdout?.on("data", (chunk: Buffer) => this.appendChunk(runtime, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendChunk(runtime, chunk));
    child.once("error", (error) => {
      if (!child.pid) {
        runtime.group = null;
        runtime.child = null;
        runtime.pid = null;
        this.markFailed(runtime, spawnFailure(project, error));
      }
    });
    child.once("exit", (code, signal) => {
      runtime.child = null;
      if (runtime.cleanup || !runtime.group) return;
      const failure = processExitFailure(project, runtime.logs, code, signal);
      void this.cleanupRuntime(runtime).then(() => this.markFailed(runtime, failure), () => undefined);
    });
    this.onChange(project.id, "runtime");

    // `beforeSpawn` and spawn ran admitted; readiness polling is long and SQL-free.
    await idleWithCompletion(this.admission, () => this.awaitReady(project, runtime));
  }

  private async awaitReady(project: Project, runtime: RuntimeEntry): Promise<void> {
    const deadline = Date.now() + project.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (this.closing || !runtime.child || runtime.phase !== "starting") {
        if (this.closing) await this.cleanupRuntime(runtime);
        if (runtime.cleanup) await runtime.cleanup;
        throw new Error(runtime.error ?? "Proces zakończył się podczas startu.");
      }
      if (await this.isHealthy(project) && !this.closing && runtime.child && runtime.phase === "starting") {
        runtime.phase = "running";
        runtime.error = null;
        runtime.failure = null;
        this.onChange(project.id, "runtime");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.stop(project.id);
    this.markFailed(runtime, timeoutFailure(project));
    throw new Error(runtime.error!);
  }

  async stop(projectId: string): Promise<void> {
    const runtime = this.runtimes.get(projectId);
    if (!runtime) return;
    await idleWithCompletion(this.admission, () => this.cleanupRuntime(runtime));
  }

  private cleanupRuntime(runtime: RuntimeEntry): Promise<void> {
    if (runtime.cleanup) return runtime.cleanup;
    runtime.phase = "stopping";
    this.onChange(runtime.projectId, "runtime");
    runtime.cleanup = (async () => {
      try {
        await runtime.group?.stop();
        runtime.group = null;
        runtime.child = null;
        runtime.pid = null;
        runtime.phase = "stopped";
        runtime.error = null;
        runtime.failure = null;
        this.stopResourceMonitoring(runtime);
        this.append(runtime, "process_stopped_by=worktree-control");
      } catch (error) {
        // Keep the group and PID, so capacity stays occupied and stop can be retried.
        this.markFailed(runtime, {
          code: "process_exit",
          title: "Nie udało się zatrzymać grupy procesów",
          message: error instanceof Error ? error.message : String(error),
          technicalDetails: `process_group=${runtime.pid} cleanup=unconfirmed`,
          suggestion: "Ponów zatrzymanie i sprawdź logi kontrolera.",
        });
        throw error;
      } finally {
        runtime.cleanup = null;
        this.onChange(runtime.projectId, "runtime");
      }
    })();
    return runtime.cleanup;
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.runtimes.keys()].map((id) => this.stop(id)));
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Nie zakończono wszystkich serwerów.");
  }

  /** Closing is permanent for this controller; queued or preflight starts cannot spawn. */
  closeAdmission(): void { this.closing = true; }

  private assertStartAdmission(): void {
    if (this.closing) throw new Error("Kontroler jest zamykany i nie przyjmuje nowych operacji.");
  }

  private async isHealthy(project: Project): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${project.port}${project.healthcheckPath}`, {
        signal: AbortSignal.timeout(800),
      });
      return response.status < 500;
    } catch {
      // A dev server may intentionally expose HTTPS or bind only to a LAN address.
      // An owned child that has opened the configured TCP port is ready enough for switching.
      return isPortOpen(project.port);
    }
  }

  private appendChunk(runtime: RuntimeEntry, chunk: Buffer): void {
    for (const line of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) this.append(runtime, line, "logs");
  }

  private startResourceMonitoring(runtime: RuntimeEntry): void {
    if (!runtime.pid || runtime.resourceTimer) return;
    void this.sampleResources(runtime, runtime.pid);
    runtime.resourceTimer = setInterval(() => {
      if (runtime.pid) void this.sampleResources(runtime, runtime.pid);
    }, this.resourceSampleIntervalMs);
    runtime.resourceTimer.unref();
  }

  private stopResourceMonitoring(runtime: RuntimeEntry): void {
    if (runtime.resourceTimer) clearInterval(runtime.resourceTimer);
    runtime.resourceTimer = null;
    runtime.previousResourceSample = null;
    if (runtime.resources.status === "available" || runtime.resources.status === "unavailable") {
      runtime.resources = {
        ...runtime.resources,
        status: "stale",
        currentRssBytes: null,
        cpuPercent: null,
        processCount: null,
      };
    }
  }

  private async sampleResources(runtime: RuntimeEntry, processGroupId: number): Promise<void> {
    try {
      const sample = await this.resourceSampler.sample(processGroupId);
      if (runtime.pid !== processGroupId || !runtime.child) return;
      const sampledAt = new Date().toISOString();
      const previous = runtime.previousResourceSample;
      const processDelta = previous ? sample.processCpuTicks - previous.processCpuTicks : 0;
      const hostDelta = previous ? sample.hostCpuTicks - previous.hostCpuTicks : 0;
      const cpuPercent = previous && processDelta >= 0 && hostDelta > 0
        ? Math.round((processDelta / hostDelta) * sample.cpuCount * 10_000) / 100
        : null;
      const history = [...runtime.resources.history, { sampledAt, rssBytes: sample.rssBytes }]
        .slice(-this.maxResourceHistoryPoints);
      runtime.resources = {
        status: "available",
        currentRssBytes: sample.rssBytes,
        peakRssBytes: Math.max(runtime.resources.peakRssBytes ?? 0, sample.rssBytes),
        cpuPercent,
        processCount: sample.processCount,
        sampledAt,
        sampleAgeSeconds: 0,
        warningThresholdBytes: this.memoryWarningThresholdBytes,
        history,
      };
      runtime.previousResourceSample = sample;
    } catch {
      if (runtime.pid !== processGroupId || !runtime.child) return;
      runtime.resources = {
        ...runtime.resources,
        status: this.resourceSampler.supported ? "unavailable" : "unsupported",
        currentRssBytes: null,
        cpuPercent: null,
        processCount: null,
      };
    }
  }

  private append(runtime: RuntimeEntry, line: string, change: RuntimeChange = "runtime"): void {
    runtime.logs.push(line.slice(0, 4000));
    this.logs.project(runtime.projectId, line.slice(0, 4000));
    if (runtime.logs.length > MAX_LOG_LINES) runtime.logs.splice(0, runtime.logs.length - MAX_LOG_LINES);
    this.onChange(runtime.projectId, change);
  }

  private markFailed(runtime: RuntimeEntry, failure: RuntimeFailure): void {
    runtime.phase = "failed";
    runtime.error = failure.message;
    runtime.failure = failure;
    this.append(runtime, `ERROR: ${failure.code} ${failure.technicalDetails}`);
  }
}
