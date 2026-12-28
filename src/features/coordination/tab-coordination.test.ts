import { afterEach, describe, expect, it, vi } from "vitest";

type Tabs = typeof import("./tab-coordination");
type Operations = typeof import("@/features/operations/operation-client");
type Reads = typeof import("@/features/projects/project-reads-client") & Pick<Operations, "OperationError">;
type Credential = import("@/features/operations/operation-client").OperationCredential;

const KEY = "worktree-control.coordination.v1";
const LOCK_PREFIX = "worktree-control.coordination.v1.";
const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const OTHER_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"c".repeat(64)}`;
const installation: Credential = { kind: "installation", token: INSTALLATION_TOKEN };
const session: Credential = { kind: "session" };
const open: Credential = { kind: "open" };

const PROJECT_PERMISSIONS = [
  "project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write", "profiles:select",
  "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "secrets:read", "secrets:write", "roles:manage", "worker:execute",
];
const INSTALLATION_PERMISSIONS = [
  "accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "backups:manage", "workers:manage",
  "diagnostics:read", "vault:recover",
];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null = null) =>
  json(status, { error: { category, status, reason, retry, effect } });
const stale = (reason = "invalid_coordination_session") => refusal("unauthenticated", 401, reason, "reauthenticate");

const fullDescription = (mode: string) => ({
  actor: { kind: "installation", accountId: null }, mode, listener: "api", fullAuthority: true, installationPermissions: [...INSTALLATION_PERMISSIONS],
  projects: [{ projectId: "alpha", permissions: [...PROJECT_PERMISSIONS] }], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
});
const humanDescription = (accountId: string) => ({
  actor: { kind: "human", accountId }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
  projects: [{ projectId: "alpha", permissions: ["project:read"] }], projectsTruncated: false,
  freshLogin: { state: "satisfied", validUntil: "2030-01-01T00:10:00.000Z" },
});
const item = (projectId: string) => ({ projectId, name: `${projectId} project`, status: "active", registrations: [], registrationsTruncated: false });
const FIRST_PAGE = Array.from({ length: 100 }, (_, index) => item(`p${String(index).padStart(4, "0")}`));
const statusBody = { projectId: "alpha", name: "Alpha", status: "active", revision: 1, writable: true, compact: false, registrations: [], registrationsTruncated: false };
const worktreesBody = { projectId: "alpha", registrations: [], registrationsTruncated: false };
const registrationDetail = (registrationId: string) => ({
  registrationId, name: `${registrationId} app`, port: 3000, phase: "stopped", worktreePath: null, claim: "none", mappingVersion: 1,
  selectedWorktreePath: null, startedAt: null, managedServer: false, failure: null, repositoryPath: "/work", launch: { executable: "pnpm", args: ["dev"] },
});
/** A full first `project.status` page: the most registrations one page releases. */
const REGISTRATIONS = Array.from({ length: 16 }, (_, index) => registrationDetail(`r${String(index).padStart(4, "0")}`));
const archiveInput = { projectId: "alpha", expectedRevision: 1 };
const archived = { project: { projectId: "alpha", name: "Alpha", status: "archived", revision: 2 } };
const MUTATION_KEY = "archive-1";

const sessionId = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const secretOf = (n: number) => `wcs_${sessionId(n)}_${n.toString(16).padStart(64, "0")}`;
const EXPIRES = "2030-01-01T00:02:00.000Z";

interface Call { op: string; headers: Headers; init: RequestInit; body: string }
type Override = (call: Call) => Response | Promise<Response> | undefined;

/** Waits for the request's own signal: a held answer that the client stops ends with its reason. */
function held(init: RequestInit, gate: Promise<Response> = new Promise<Response>(() => undefined)): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    gate.then(resolve, reject);
  });
}
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** A controller double: sessions bound to the current account (cookie) or token, two-page listings when asked. */
class Server {
  account = "ada";
  token: string | null = INSTALLATION_TOKEN;
  capacity = true;
  pages = 1;
  /** `project.status` pages: 1, or a full truncated page and then an empty last one. */
  statusPages = 1;
  next = 1;
  readonly sessions = new Map<string, { id: string; owner: string; live: boolean }>();
  readonly calls: Call[] = [];
  readonly overrides: Override[] = [];
  readonly fetch = vi.fn((path: string, init: RequestInit) => this.handle(path, init));
  constructor(readonly mode: "account" | "token" | "open") {}

  private owner(headers: Headers): string {
    return this.mode === "account" ? `account:${this.account}` : this.mode === "token" ? `token:${headers.get("authorization") ?? ""}` : "open";
  }
  ops() { return this.calls.map(call => call.op); }
  presented() { return this.calls.map(call => [call.op, call.headers.get("coordination-session")] as const); }
  invalidate() { for (const entry of this.sessions.values()) entry.live = false; }

  private async handle(path: string, init: RequestInit): Promise<Response> {
    const call: Call = { op: path.replace("/api/operations/", ""), headers: new Headers(init.headers), init, body: String(init.body) };
    this.calls.push(call);
    for (const override of this.overrides) {
      const answer = override(call);
      if (answer !== undefined) return answer;
    }
    const presented = call.headers.get("coordination-session");
    const entry = presented === null ? undefined : this.sessions.get(presented);
    const bound = () => entry !== undefined && entry.live && entry.owner === this.owner(call.headers);
    switch (call.op) {
      case "coordination.open": {
        if (!this.capacity) return refusal("busy", 503, "coordination_capacity", "retry", "not_started");
        const n = this.next++;
        this.sessions.set(secretOf(n), { id: sessionId(n), owner: this.owner(call.headers), live: true });
        return json(200, { sessionId: sessionId(n), secret: secretOf(n), expiresAt: EXPIRES });
      }
      case "coordination.renew":
        return bound() ? json(200, { sessionId: entry!.id, expiresAt: EXPIRES }) : stale("coordination_session_not_live");
      case "coordination.close":
        if (entry) entry.live = false;
        return json(200, { sessionId: entry?.id ?? sessionId(0), closedAt: EXPIRES });
      default:
        if (presented !== null && !bound()) return stale();
    }
    switch (call.op) {
      case "session.describe":
        return json(200, this.mode === "account" ? humanDescription(this.account) : fullDescription(this.mode));
      case "project.list": {
        const cursor = (JSON.parse(call.body) as { cursor?: string }).cursor;
        if (this.pages === 1) return json(200, { items: [item("alpha")], nextCursor: null });
        return cursor === undefined ? json(200, { items: FIRST_PAGE, nextCursor: "c1" }) : json(200, { items: [item("q0000")], nextCursor: null });
      }
      case "project.status": {
        if (this.statusPages === 1) return json(200, statusBody);
        const after = (JSON.parse(call.body) as { afterRegistrationId?: string }).afterRegistrationId;
        return json(200, after === undefined ? { ...statusBody, registrations: REGISTRATIONS, registrationsTruncated: true } : statusBody);
      }
      case "project.worktrees": return json(200, worktreesBody);
      case "project.archive": {
        const input = JSON.parse(call.body) as { projectId: string; expectedRevision: number };
        return json(200, { project: { projectId: input.projectId, name: "Alpha", status: "archived", revision: input.expectedRevision + 1 } });
      }
    }
    return json(404, {});
  }
}

function memoryStorage({ refuse = false } = {}) {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { if (refuse) throw new DOMException("Refused.", "QuotaExceededError"); map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
  };
}
/** Exclusive locks of one origin; `held` names locks another tab holds. */
function fakeLocks() {
  const held = new Set<string>();
  const requested: string[] = [];
  return {
    held, requested,
    request(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown) {
      requested.push(name);
      if (held.has(name)) return Promise.resolve(callback(null));
      if (!options.ifAvailable) throw new Error("The client must never wait for a lock.");
      held.add(name);
      return Promise.resolve(callback({ name, mode: "exclusive" })).finally(() => held.delete(name));
    },
  };
}

interface Setup {
  mode: "account" | "token" | "open";
  storage?: ReturnType<typeof memoryStorage> | null;
  locks?: ReturnType<typeof fakeLocks> | null;
  navigation?: string;
}
async function setup({ mode, storage = memoryStorage(), locks = fakeLocks(), navigation = "navigate" }: Setup) {
  const server = new Server(mode);
  vi.stubGlobal("fetch", server.fetch);
  vi.stubGlobal("sessionStorage", storage ?? undefined);
  vi.stubGlobal("navigator", locks ? { locks } : {});
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: navigation }] as unknown as PerformanceEntryList);
  vi.resetModules();
  const tabs: Tabs = await import("./tab-coordination");
  const { OperationError } = await import("@/features/operations/operation-client");
  const reads: Reads = { ...await import("@/features/projects/project-reads-client"), OperationError };
  return { server, storage, locks, tabs, reads };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function failure(reads: Reads, promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(reads.OperationError);
    return error as InstanceType<Reads["OperationError"]>;
  }
  throw new Error("Expected the read to fail.");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("tab coordination: binding and presentation", () => {
  it("opens lazily on the first read and presents the binding with the original credential on every page and read", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.pages = 2;
    const tab = tabs.beginTabCoordination("token");
    await flush();
    expect(server.fetch).not.toHaveBeenCalled();
    expect(await reads.listAllProjects(installation, undefined, tab)).toHaveLength(101);
    await reads.projectStatus(installation, "alpha", undefined, tab);
    await reads.projectWorktrees(installation, "alpha", undefined, tab);
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["project.list", secretOf(1)], ["project.list", secretOf(1)],
      ["project.status", secretOf(1)], ["project.worktrees", secretOf(1)],
    ]);
    for (const call of server.calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
      expect(call.init).toMatchObject({ credentials: "omit", redirect: "error", mode: "same-origin", referrerPolicy: "strict-origin" });
      expect(call.headers.get("idempotency-key")).toBeNull();
    }
    expect(server.calls[0]!.body).toBe("{}");
  });

  it("keeps the unbound path without a handle and keeps describe unbound", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    tabs.beginTabCoordination("token");
    await reads.listAllProjects(installation);
    await reads.projectStatus(installation, "alpha", undefined, undefined);
    await reads.describeSession(installation);
    expect(server.presented()).toEqual([["project.list", null], ["project.status", null], ["session.describe", null]]);
  });

  it("sends the cookie alone in account scope and the open credential alone in open scope", async () => {
    for (const [mode, credential, init] of [["account", session, "same-origin"], ["open", open, "omit"]] as const) {
      const { server, tabs, reads } = await setup({ mode });
      const tab = tabs.beginTabCoordination(mode, "ada");
      await reads.projectStatus(credential, "alpha", undefined, tab);
      for (const call of server.calls) {
        expect(call.init.credentials).toBe(init);
        expect(call.headers.get("authorization")).toBeNull();
      }
      expect(server.ops()).toEqual(mode === "account" ? ["coordination.open", "session.describe", "project.status"] : ["coordination.open", "project.status"]);
    }
  });

  it("refuses a credential of another scope, a foreign handle and an account handle without an account, before any request", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    expect((await failure(reads, reads.projectStatus(session, "alpha", undefined, tab))).reason).toBe("coordination_scope_mismatch");
    const foreign = Object.freeze({ scope: "token", accountId: null }) as import("./tab-coordination").TabCoordination;
    expect((await failure(reads, reads.projectStatus(installation, "alpha", undefined, foreign))).reason).toBe("invalid_coordination");
    const nobody = tabs.beginTabCoordination("account");
    expect((await failure(reads, reads.listAllProjects(session, undefined, nobody))).reason).toBe("invalid_coordination");
    expect((await failure(reads, reads.projectStatus(installation, "-bad", undefined, tab))).reason).toBe("invalid_project_id");
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("never presents one token's session with another token", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    await reads.projectStatus({ kind: "installation", token: OTHER_TOKEN }, "alpha", undefined, tab);
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["project.status", secretOf(1)], ["coordination.open", null], ["project.status", secretOf(2)],
    ]);
    expect(server.calls[2]!.headers.get("authorization")).toBe(`Bearer ${OTHER_TOKEN}`);
  });
});

describe("tab coordination: lifecycle answers", () => {
  it("refuses an open answer without the secret of the session it names, and never repeats the open", async () => {
    const answers = [
      { sessionId: sessionId(1) },
      { sessionId: sessionId(1), secret: secretOf(2), expiresAt: EXPIRES },
      { sessionId: sessionId(1), secret: secretOf(1).toUpperCase(), expiresAt: EXPIRES },
      { sessionId: sessionId(1), secret: secretOf(1), expiresAt: "2030-01-01T00:02:00Z" },
      { sessionId: sessionId(1), secret: secretOf(1), expiresAt: EXPIRES, extra: true },
      { sessionId: "not-a-uuid", secret: `wcs_not-a-uuid_${"0".repeat(64)}`, expiresAt: EXPIRES },
    ];
    for (const answer of answers) {
      const { server, tabs, reads } = await setup({ mode: "token" });
      server.overrides.push(call => call.op === "coordination.open" ? json(200, answer) : undefined);
      const tab = tabs.beginTabCoordination("token");
      const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tab));
      expect(error.status).toBe(0);
      expect(JSON.stringify({ ...error, message: error.message })).not.toContain("wcs_");
      expect(server.ops()).toEqual(["coordination.open"]);
    }
  });

  it("a lost open answer fails the read and is never retried; the next read opens a new session", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    let first = true;
    server.overrides.push(call => {
      if (call.op !== "coordination.open" || !first) return undefined;
      first = false;
      return Promise.reject(new TypeError("Failed to fetch"));
    });
    const tab = tabs.beginTabCoordination("token");
    expect((await failure(reads, reads.projectStatus(installation, "alpha", undefined, tab))).reason).toBe("transport_failed");
    expect(server.ops()).toEqual(["coordination.open"]);
    await reads.projectStatus(installation, "alpha", undefined, tab);
    expect(server.ops()).toEqual(["coordination.open", "coordination.open", "project.status"]);
  });

  it("a lifecycle refusal with an effect state is read as released; outcome_unknown only with the unknown effect", async () => {
    for (const [answer, expected] of [
      [refusal("unavailable", 503, "store_unavailable", "retry", "not_started"), [503, "store_unavailable"]],
      [refusal("outcome_unknown", 409, "outcome_unknown", "inspect_first", "unknown"), [409, "outcome_unknown"]],
      [refusal("internal", 500, "x", "none", "unknown"), [500, "malformed_error"]],
      [refusal("internal", 500, "x", "none", "done"), [500, "malformed_error"]],
    ] as const) {
      const { server, tabs, reads } = await setup({ mode: "token" });
      server.overrides.push(call => call.op === "coordination.open" ? answer.clone() : undefined);
      const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tabs.beginTabCoordination("token")));
      expect([error.status, error.reason]).toEqual(expected);
    }
  });
});

describe("tab coordination: recovery", () => {
  it("discards a stale binding and restarts the listing once from its first page with a fresh session", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.pages = 2;
    server.overrides.push(call => {
      if (call.op === "project.list" && call.headers.get("coordination-session") === secretOf(1) && JSON.parse(call.body).cursor) server.invalidate();
      return undefined;
    });
    const tab = tabs.beginTabCoordination("token");
    const listed = await reads.listAllProjects(installation, undefined, tab);
    expect(listed).toHaveLength(101);
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["project.list", secretOf(1)], ["project.list", secretOf(1)],
      ["coordination.open", null], ["project.list", secretOf(2)], ["project.list", secretOf(2)],
    ]);
    expect(JSON.parse(server.calls[4]!.body)).toEqual({ limit: 100 });
  });

  it("a second stale refusal is coordination_lost: never unbound, never a sign-out status", async () => {
    for (const reason of ["invalid_coordination_session", "coordination_session_not_live", "coordination_session_changed"]) {
      const { server, tabs, reads } = await setup({ mode: "token" });
      server.overrides.push(call => call.op === "project.status" ? stale(reason) : undefined);
      const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tabs.beginTabCoordination("token")));
      // Retryable by a later read, as the dashboards classify it: unavailable, not a lost login and not an untrusted answer.
      expect([error.status, error.reason, error.category, error.retry]).toEqual([0, "coordination_lost", "unavailable", "retry"]);
      expect(server.presented()).toEqual([
        ["coordination.open", null], ["project.status", secretOf(1)], ["coordination.open", null], ["project.status", secretOf(2)],
      ]);
    }
  });

  it("after a presented refusal a capacity refusal is coordination_lost, not an unbound read", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    server.invalidate();
    server.capacity = false;
    const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tab));
    expect(error.reason).toBe("coordination_lost");
    expect(server.presented().slice(2)).toEqual([["project.status", secretOf(1)], ["coordination.open", null]]);
  });

  it("other coordination refusals are not a lost login and keep the binding; only the controller's unavailability is retryable", async () => {
    const cases: Array<[string, string | null, string | null]> = [
      ["coordination_unavailable", "unavailable", "retry"],
      ["coordination_purpose_mismatch", null, null],
      ["invalid_coordination_presentation", null, null],
      ["coordination_listener_excluded", null, null],
    ];
    for (const [reason, category, retry] of cases) {
      const { server, tabs, reads } = await setup({ mode: "token" });
      let refuse = true;
      server.overrides.push(call => {
        if (call.op !== "project.status" || !refuse) return undefined;
        refuse = false;
        return refusal("unauthenticated", 401, reason, "reauthenticate");
      });
      const tab = tabs.beginTabCoordination("token");
      const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tab));
      expect([error.status, error.reason, error.category, error.retry]).toEqual([0, "coordination_unavailable", category, retry]);
      await reads.projectStatus(installation, "alpha", undefined, tab);
      expect(server.presented()).toEqual([["coordination.open", null], ["project.status", secretOf(1)], ["project.status", secretOf(1)]]);
    }
  });

  it("a torn or unreleased 401 under a presented binding stays a lost login and triggers no reopen", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.overrides.push(call => call.op === "project.status" ? json(401, { error: { category: "unauthenticated", reason: "invalid_coordination_session" } }) : undefined);
    const error = await failure(reads, reads.projectStatus(installation, "alpha", undefined, tabs.beginTabCoordination("token")));
    expect([error.status, error.reason, error.retry]).toEqual([401, "malformed_error", "reauthenticate"]);
    expect(server.ops()).toEqual(["coordination.open", "project.status"]);
  });

  it("a first open refused for capacity leaves reads unbound and does not reopen within the cool-down", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.capacity = false;
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    await reads.projectWorktrees(installation, "alpha", undefined, tab);
    expect(server.presented()).toEqual([["coordination.open", null], ["project.status", null], ["project.worktrees", null]]);
  });
});

describe("tab coordination: account scope", () => {
  it("shows a new binding belongs to the handle's account with a bound describe before any read", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    await reads.listAllProjects(session, undefined, tabs.beginTabCoordination("account", "ada"));
    expect(server.presented()).toEqual([["coordination.open", null], ["session.describe", secretOf(1)], ["project.list", secretOf(1)]]);
  });

  it("a cookie switched to another account before the open is a session loss: nothing is read, closed or signed out", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    server.account = "bob";
    const error = await failure(reads, reads.listAllProjects(session, undefined, tabs.beginTabCoordination("account", "ada")));
    expect([error.status, error.reason, error.category]).toEqual([401, "account_changed", "unauthenticated"]);
    expect(server.ops()).toEqual(["coordination.open", "session.describe"]);
  });

  it("a cookie switched after the binding: the stale refusal reopens once, the other account is refused and its reads never run", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    const tab = tabs.beginTabCoordination("account", "ada");
    await reads.projectStatus(session, "alpha", undefined, tab);
    server.account = "bob";
    const error = await failure(reads, reads.projectStatus(session, "alpha", undefined, tab));
    expect(error.reason).toBe("account_changed");
    expect(server.presented().slice(3)).toEqual([["project.status", secretOf(1)], ["coordination.open", null], ["session.describe", secretOf(2)]]);
    expect(server.ops()).not.toContain("coordination.close");
  });

  it("an account tab never reads unbound for lack of capacity: not on the first open, its waiters, the cool-down or a cookie switched A→B→A", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { server, tabs, reads } = await setup({ mode: "account" });
    server.capacity = false;
    // Another tab signs in as bob and back as ada around every unbound request: describes before and after
    // an unbound read would both show ada while the read itself answered for bob.
    server.overrides.push(call => {
      if (call.op.startsWith("coordination.") || call.headers.get("coordination-session") !== null) return undefined;
      server.account = call.op === "session.describe" ? "ada" : "bob";
      return call.op === "project.list" ? json(200, { items: [item("bobs")], nextCursor: null }) : undefined;
    });
    const tab = tabs.beginTabCoordination("account", "ada");
    const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([
      reads.listAllProjects(session, undefined, tab), reads.projectStatus(session, "alpha", undefined, tab), reads.projectWorktrees(session, "alpha", undefined, tab),
    ]);
    // Within the cool-down nothing is requested, and the read still fails closed.
    now += 29_000;
    results.push(...await Promise.allSettled([reads.listAllProjects(session, undefined, tab)]));
    for (const result of results) {
      expect(result.status).toBe("rejected");
      // Retryable and never a lost login: the dashboard keeps the sign-in and its next refresh tries again.
      expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 0, reason: "coordination_capacity", category: "unavailable", retry: "retry" });
    }
    expect(server.presented()).toEqual([["coordination.open", null]]);

    // After the cool-down another open is tried; refused again, it still reads nothing unbound.
    now += 2_000;
    expect((await failure(reads, reads.projectStatus(session, "alpha", undefined, tab))).reason).toBe("coordination_capacity");
    expect(server.presented()).toEqual([["coordination.open", null], ["coordination.open", null]]);

    // Once capacity returns, the next refresh after the cool-down binds and reads bound.
    server.capacity = true;
    now += 31_000;
    expect(await reads.listAllProjects(session, undefined, tab)).toEqual([item("alpha")]);
    expect(server.presented().slice(2)).toEqual([["coordination.open", null], ["session.describe", secretOf(1)], ["project.list", secretOf(1)]]);
    expect(server.calls.every(call => call.op.startsWith("coordination.") || call.headers.get("coordination-session") !== null)).toBe(true);
  });

  it("another account's handle never inherits the first one's binding or cool-down", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    server.capacity = false;
    expect((await failure(reads, reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada")))).reason).toBe("coordination_capacity");
    server.capacity = true;
    server.account = "bob";
    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "bob"));
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["coordination.open", null], ["session.describe", secretOf(1)], ["project.status", secretOf(1)],
    ]);
  });
});

describe("tab coordination: concurrency and cancellation", () => {
  it("concurrent reads share one open; a cancelled waiter neither cancels it nor loses the binding", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const gate = deferred<void>();
    let opens = 0;
    server.overrides.push(call => {
      if (call.op !== "coordination.open" || opens++ > 0) return undefined;
      return held(call.init, gate.promise.then(() => json(200, { sessionId: sessionId(9), secret: secretOf(9), expiresAt: EXPIRES })));
    });
    server.sessions.set(secretOf(9), { id: sessionId(9), owner: `token:Bearer ${INSTALLATION_TOKEN}`, live: true });
    const tab = tabs.beginTabCoordination("token");
    const cancel = new AbortController();
    const reason = new Error("custom reason");
    const first = reads.projectStatus(installation, "alpha", cancel.signal, tab);
    const second = reads.projectWorktrees(installation, "alpha", undefined, tab);
    await flush();
    cancel.abort(reason);
    await expect(first).rejects.toBe(reason);
    gate.resolve();
    await second;
    await reads.projectStatus(installation, "alpha", undefined, tab);
    expect(server.presented()).toEqual([["coordination.open", null], ["project.worktrees", secretOf(9)], ["project.status", secretOf(9)]]);
    expect(server.calls[0]!.init.signal?.aborted).toBe(false);
  });

  it("a sibling's lost login stops a held reopen at once and rejects its waiter with that refusal", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    const gate = deferred<Response>();
    server.overrides.push(call => {
      if (call.op === "project.worktrees") return gate.promise;
      if (call.op === "project.list") return stale();
      if (call.op === "coordination.open") return held(call.init);
      return undefined;
    });
    const sibling = reads.projectWorktrees(installation, "alpha", undefined, tab);
    await flush();
    const reader = reads.listAllProjects(installation, undefined, tab);
    const readerSettled = { done: false };
    reader.catch(() => undefined).finally(() => { readerSettled.done = true; });
    for (let i = 0; i < 50 && !server.ops().includes("coordination.open", 1); i++) await flush();
    const reopen = server.calls.at(-1)!;
    expect(reopen.op).toBe("coordination.open");
    expect(readerSettled.done).toBe(false);
    gate.resolve(refusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    const lost = await failure(reads, sibling);
    expect([lost.status, lost.reason]).toEqual([401, "invalid_credential"]);
    await expect(reader).rejects.toBe(lost);
    expect(reopen.init.signal?.aborted).toBe(true);
  });

  it("a held lifecycle request is stopped by its deadline as a transport failure", async () => {
    vi.useFakeTimers();
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.overrides.push(call => call.op === "coordination.open" ? held(call.init) : undefined);
    const read = reads.projectStatus(installation, "alpha", undefined, tabs.beginTabCoordination("token"));
    const outcome = failure(reads, read);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await outcome).reason).toBe("transport_failed");
    expect(server.calls[0]!.init.signal?.aborted).toBe(true);
  });
});

describe("tab coordination: end and close", () => {
  it("an end rejects waiting reads at once and drops a late open answer without using or closing it", async () => {
    const { server, storage, tabs, reads } = await setup({ mode: "token" });
    const gate = deferred<Response>();
    server.overrides.push(call => call.op === "coordination.open" ? gate.promise : undefined);
    const tab = tabs.beginTabCoordination("token");
    const read = reads.projectStatus(installation, "alpha", undefined, tab);
    await flush();
    tabs.endTabCoordination({ close: true });
    expect((await failure(reads, read)).reason).toBe("coordination_ended");
    gate.resolve(json(200, { sessionId: sessionId(1), secret: secretOf(1), expiresAt: EXPIRES }));
    await flush();
    expect(server.ops()).toEqual(["coordination.open"]);
    expect(storage!.map.size).toBe(0);
    expect((await failure(reads, reads.projectStatus(installation, "alpha", undefined, tab))).reason).toBe("coordination_ended");
    expect(server.ops()).toEqual(["coordination.open"]);
  });

  it("an explicit close is dispatched synchronously with the last credential, bounded, and never awaited", async () => {
    const { server, storage, locks, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    await flush();
    expect(storage!.map.has(KEY)).toBe(true);
    server.overrides.push(call => call.op === "coordination.close" ? new Promise<Response>(() => undefined) : undefined);
    tabs.endTabCoordination({ close: true });
    const close = server.calls.at(-1)!;
    expect(close.op).toBe("coordination.close");
    expect(close.body).toBe("{}");
    expect(close.headers.get("coordination-session")).toBe(secretOf(1));
    expect(close.headers.get("authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    expect(close.init).toMatchObject({ keepalive: true, credentials: "omit", redirect: "error", method: "POST" });
    expect(close.init.signal).toBeInstanceOf(AbortSignal);
    expect(storage!.map.size).toBe(0);
    await flush();
    expect(locks!.held.size).toBe(0);
  });

  it("an end without close sends nothing; the same identity reuses the handle and another identity ends it", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    const first = tabs.beginTabCoordination("account", "ada");
    expect(tabs.beginTabCoordination("account", "ada")).toBe(first);
    await reads.projectStatus(session, "alpha", undefined, first);
    const other = tabs.beginTabCoordination("account", "bob");
    expect(other).not.toBe(first);
    expect((await failure(reads, reads.projectStatus(session, "alpha", undefined, first))).reason).toBe("coordination_ended");
    tabs.endTabCoordination();
    expect(server.ops()).not.toContain("coordination.close");
  });

  it("an end aborts the handle's end signal, and no other handle's", async () => {
    const { tabs, reads } = await setup({ mode: "account" });
    const first = tabs.beginTabCoordination("account", "ada");
    const ended = reads.tabCoordinationEnd(first)!;
    expect(ended).toBeInstanceOf(AbortSignal);
    expect(ended.aborted).toBe(false);
    expect(reads.tabCoordinationEnd({ scope: "account", accountId: "ada" })).toBeNull();
    // Another identity ends the first handle; its own signal stays live until its end.
    const other = tabs.beginTabCoordination("account", "bob");
    expect(ended.aborted).toBe(true);
    expect(ended.reason).toBeInstanceOf(tabs.TabCoordinationEnded);
    const next = reads.tabCoordinationEnd(other)!;
    expect(next.aborted).toBe(false);
    tabs.endTabCoordination();
    expect(next.aborted).toBe(true);
  });

  it("a read that settles after an end reports the end, not its data", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    const gate = deferred<Response>();
    server.overrides.push(call => call.op === "project.worktrees" ? gate.promise : undefined);
    const read = reads.projectWorktrees(installation, "alpha", undefined, tab);
    await flush();
    tabs.endTabCoordination();
    gate.resolve(json(200, worktreesBody));
    expect((await failure(reads, read)).reason).toBe("coordination_ended");
  });
});

describe("tab coordination: tab storage and Web Locks", () => {
  it("stores only the binding under its key once its lock is held; the lock name carries no secret or ID", async () => {
    const { storage, locks, tabs, reads } = await setup({ mode: "account" });
    const local = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal("localStorage", local);
    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada"));
    await flush();
    expect([...storage!.map.keys()]).toEqual([KEY]);
    const record = JSON.parse(storage!.map.get(KEY)!) as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["accountId", "lock", "scope", "secret", "sessionId", "v"]);
    expect(record).toMatchObject({ v: 1, scope: "account", accountId: "ada", sessionId: sessionId(1), secret: secretOf(1) });
    expect(locks!.requested).toEqual([`${LOCK_PREFIX}${record.lock as string}`]);
    expect(locks!.requested[0]).not.toContain(sessionId(1));
    expect(locks!.requested[0]).not.toContain(secretOf(1).slice(41));
    expect(local.setItem).not.toHaveBeenCalled();
  });

  it("a refused tab storage or missing Web Locks leave a working memory-only binding", async () => {
    for (const environment of [{ storage: memoryStorage({ refuse: true }) }, { locks: null }, { storage: null }] as const) {
      const { server, storage, tabs, reads } = await setup({ mode: "token", ...environment });
      const tab = tabs.beginTabCoordination("token");
      await reads.projectStatus(installation, "alpha", undefined, tab);
      await reads.projectWorktrees(installation, "alpha", undefined, tab);
      await flush();
      expect(server.presented()).toEqual([["coordination.open", null], ["project.status", secretOf(1)], ["project.worktrees", secretOf(1)]]);
      expect(storage?.map.size ?? 0).toBe(0);
    }
  });

  const storedRecord = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 1, scope: "account", accountId: "ada", sessionId: sessionId(7), secret: secretOf(7), lock: "0".repeat(32), ...overrides });
  const reloadSetup = async (options: { record?: string; held?: boolean; navigation?: string; locks?: boolean } = {}) => {
    const storage = memoryStorage();
    storage.map.set(KEY, options.record ?? storedRecord());
    const locks = fakeLocks();
    if (options.held) locks.held.add(`${LOCK_PREFIX}${"0".repeat(32)}`);
    const context = await setup({ mode: "account", storage, locks: options.locks === false ? null : locks, navigation: options.navigation ?? "reload" });
    context.server.sessions.set(secretOf(7), { id: sessionId(7), owner: "account:ada", live: true });
    context.server.next = 8;
    return context;
  };

  it("a reload adopts the stored binding under its exclusive lock by one renew, and keeps it stored", async () => {
    const { server, storage, tabs, reads } = await reloadSetup();
    const tab = tabs.beginTabCoordination("account", "ada");
    await flush();
    expect(server.fetch).not.toHaveBeenCalled();
    await reads.projectStatus(session, "alpha", undefined, tab);
    await reads.projectWorktrees(session, "alpha", undefined, tab);
    expect(server.presented()).toEqual([
      ["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)], ["project.status", secretOf(7)], ["project.worktrees", secretOf(7)],
    ]);
    expect(server.calls[0]!.body).toBe("{}");
    expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ sessionId: sessionId(7) });
  });

  it("a stale adopted binding followed by a capacity refusal never reads unbound, for any waiter", async () => {
    const { server, tabs, reads } = await reloadSetup();
    server.invalidate();
    server.capacity = false;
    const tab = tabs.beginTabCoordination("account", "ada");
    const results = await Promise.allSettled([
      reads.projectStatus(session, "alpha", undefined, tab), reads.projectWorktrees(session, "alpha", undefined, tab),
      reads.listAllProjects(session, undefined, tab),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toMatchObject({ status: 0, reason: "coordination_lost" });
    }
    expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["coordination.open", null]]);
  });

  it("a stale adopted binding is replaced by a fresh open", async () => {
    const { server, tabs, reads } = await reloadSetup();
    server.invalidate();
    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada"));
    expect(server.presented()).toEqual([
      ["coordination.renew", secretOf(7)], ["coordination.open", null], ["session.describe", secretOf(8)], ["project.status", secretOf(8)],
    ]);
  });

  it("a duplicated tab discards its inherited copy without sending or closing the original's secret", async () => {
    const { server, storage, tabs, reads } = await reloadSetup({ held: true });
    const tab = tabs.beginTabCoordination("account", "ada");
    await flush();
    expect(storage!.map.has(KEY)).toBe(false);
    tabs.endTabCoordination({ close: true });
    const again = tabs.beginTabCoordination("account", "ada");
    await reads.projectStatus(session, "alpha", undefined, again);
    tabs.endTabCoordination({ close: true });
    expect(tab).not.toBe(again);
    for (const call of server.calls) expect(call.headers.get("coordination-session")).not.toBe(secretOf(7));
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["session.describe", secretOf(8)], ["project.status", secretOf(8)], ["coordination.close", secretOf(8)],
    ]);
  });

  it("a duplicate's first read opens its own session instead of the inherited one", async () => {
    const { server, tabs, reads } = await reloadSetup({ held: true });
    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada"));
    expect(server.ops()[0]).toBe("coordination.open");
    expect(server.presented().map(([, secret]) => secret)).not.toContain(secretOf(7));
  });

  it("adopts nothing without a reload, without Web Locks, for another identity or a malformed record", async () => {
    const cases = [
      { navigation: "navigate" }, { navigation: "back_forward" }, { locks: false },
      { record: storedRecord({ accountId: "bob" }) }, { record: storedRecord({ scope: "token", accountId: null }) },
      { record: storedRecord({ secret: secretOf(6) }) }, { record: storedRecord({ extra: 1 }) }, { record: storedRecord({ lock: "x" }) },
      { record: "{" },
    ];
    for (const options of cases) {
      const { server, storage, tabs, reads } = await reloadSetup(options);
      const tab = tabs.beginTabCoordination("account", "ada");
      expect(storage!.map.has(KEY)).toBe(false);
      await reads.projectStatus(session, "alpha", undefined, tab);
      expect(server.ops()[0]).toBe("coordination.open");
      expect(server.presented().map(([, secret]) => secret)).not.toContain(secretOf(7));
    }
  });

  it("only the document's first handle may adopt; a sign-out clears the entry for the next sign-in", async () => {
    const { server, storage, tabs, reads } = await reloadSetup();
    tabs.beginTabCoordination("account", "bob");
    tabs.endTabCoordination();
    storage!.map.set(KEY, storedRecord());
    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada"));
    expect(server.ops()[0]).toBe("coordination.open");
    expect(storage!.map.has(KEY)).toBe(true);
    expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ sessionId: sessionId(8) });
  });

  it("an explicit close of an adopted binding before any read uses the implied cookie credential", async () => {
    const { server, tabs } = await reloadSetup();
    tabs.beginTabCoordination("account", "ada");
    await flush();
    tabs.endTabCoordination({ close: true });
    expect(server.presented()).toEqual([["coordination.close", secretOf(7)]]);
    expect(server.calls[0]!.init.credentials).toBe("same-origin");
    expect(server.calls[0]!.headers.get("authorization")).toBeNull();
  });

  // The account confirmation that follows a renew or an open: only a renewed binding survives its transient failure.
  const ADOPTED_LOCK = `${LOCK_PREFIX}${"0".repeat(32)}`;
  const boundDescribe = (call: Call) => call.op === "session.describe" && call.headers.get("coordination-session") !== null;
  /** Answers the first bound describe with `answer`; every later one reaches the server double. */
  const onFirstConfirm = (server: Server, answer: (call: Call) => Response | Promise<Response>) => {
    let first = true;
    server.overrides.push(call => {
      if (!boundDescribe(call) || !first) return undefined;
      first = false;
      return answer(call);
    });
  };
  const waitForConfirm = async (server: Server) => {
    for (let i = 0; i < 50 && !server.calls.some(boundDescribe); i++) await flush();
    expect(server.calls.some(boundDescribe)).toBe(true);
  };

  it("a renewed binding whose account confirmation fails transiently is kept, and a later independent read renews it again", async () => {
    const transient: Array<[(call: Call) => Response | Promise<Response>, number, string]> = [
      [() => Promise.reject(new TypeError("Failed to fetch")), 0, "transport_failed"],
      [() => refusal("unavailable", 503, "store_unavailable", "retry"), 503, "store_unavailable"],
      [() => json(503, {}), 503, "malformed_error"],
    ];
    for (const [answer, status, reason] of transient) {
      const { server, storage, locks, tabs, reads } = await reloadSetup();
      onFirstConfirm(server, answer);
      const tab = tabs.beginTabCoordination("account", "ada");
      const error = await failure(reads, reads.projectStatus(session, "alpha", undefined, tab));
      expect([error.status, error.reason]).toEqual([status, reason]);
      await flush();
      // The binding, its entry and its lock are kept; nothing was retried or opened meanwhile.
      expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ scope: "account", accountId: "ada", sessionId: sessionId(7) });
      expect(locks!.held.has(ADOPTED_LOCK)).toBe(true);
      expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)]]);

      // The next read is independent: one renew with the same cookie, a confirmation, then the read itself.
      await reads.projectStatus(session, "alpha", undefined, tab);
      expect(server.presented().slice(2)).toEqual([["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)], ["project.status", secretOf(7)]]);
      expect(server.calls[2]!.init.credentials).toBe("same-origin");
      expect(server.calls[2]!.headers.get("authorization")).toBeNull();
      expect(server.ops()).not.toContain("coordination.open");
      expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ sessionId: sessionId(7) });
    }
  });

  it("a renewed binding whose account confirmation runs out its deadline is kept for a later renew", async () => {
    // Only the timers are faked: response bodies are still read as usual.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { server, storage, locks, tabs, reads } = await reloadSetup();
    onFirstConfirm(server, call => held(call.init));
    const tab = tabs.beginTabCoordination("account", "ada");
    const outcome = failure(reads, reads.projectStatus(session, "alpha", undefined, tab));
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await outcome).reason).toBe("transport_failed");
    expect(server.calls[1]!.init.signal?.aborted).toBe(true);
    await flush();
    expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ sessionId: sessionId(7) });
    expect(locks!.held.has(ADOPTED_LOCK)).toBe(true);
    await reads.projectStatus(session, "alpha", undefined, tab);
    expect(server.presented()).toEqual([
      ["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)],
      ["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)], ["project.status", secretOf(7)],
    ]);
  });

  it("a renewed binding whose confirmation shows the identity lost, the binding stale or an untrusted answer is not kept", async () => {
    const lost: Array<[string, (call: Call) => Response | Promise<Response>, number, string]> = [
      ["another account", () => json(200, humanDescription("bob")), 401, "account_changed"],
      ["a lost login", () => refusal("unauthenticated", 401, "invalid_credential", "reauthenticate"), 401, "invalid_credential"],
      ["a torn refusal", () => json(401, { error: { category: "unauthenticated" } }), 401, "malformed_error"],
      ["an untrusted answer", () => json(200, {}), 0, "malformed_response"],
    ];
    for (const [, answer, status, reason] of lost) {
      const { server, storage, locks, tabs, reads } = await reloadSetup();
      onFirstConfirm(server, answer);
      const tab = tabs.beginTabCoordination("account", "ada");
      const error = await failure(reads, reads.projectStatus(session, "alpha", undefined, tab));
      expect([error.status, error.reason]).toEqual([status, reason]);
      await flush();
      expect(storage!.map.has(KEY)).toBe(false);
      expect(locks!.held.has(ADOPTED_LOCK)).toBe(false);
      expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)]]);
      // Nothing of the adopted binding is presented again: the next read opens its own.
      await reads.projectStatus(session, "alpha", undefined, tab);
      expect(server.presented().slice(2)).toEqual([["coordination.open", null], ["session.describe", secretOf(8)], ["project.status", secretOf(8)]]);
    }

    // A stale refusal of the confirmation discards the binding and the read starts once more with a fresh one.
    const refused = await reloadSetup();
    onFirstConfirm(refused.server, () => stale("coordination_session_not_live"));
    await refused.reads.projectStatus(session, "alpha", undefined, refused.tabs.beginTabCoordination("account", "ada"));
    await flush();
    expect(refused.server.presented()).toEqual([
      ["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)],
      ["coordination.open", null], ["session.describe", secretOf(8)], ["project.status", secretOf(8)],
    ]);
    expect(refused.locks!.held.has(ADOPTED_LOCK)).toBe(false);
    expect(JSON.parse(refused.storage!.map.get(KEY)!)).toMatchObject({ sessionId: sessionId(8) });
  });

  it("a newly opened session whose confirmation fails transiently is neither kept nor presented, also after a stale renew", async () => {
    // A tab without a stored binding.
    const fresh = await setup({ mode: "account" });
    onFirstConfirm(fresh.server, () => Promise.reject(new TypeError("Failed to fetch")));
    const tab = fresh.tabs.beginTabCoordination("account", "ada");
    expect((await failure(fresh.reads, fresh.reads.projectStatus(session, "alpha", undefined, tab))).reason).toBe("transport_failed");
    await flush();
    expect(fresh.storage!.map.has(KEY)).toBe(false);
    expect(fresh.locks!.held.size).toBe(0);
    await fresh.reads.projectStatus(session, "alpha", undefined, tab);
    expect(fresh.server.presented()).toEqual([
      ["coordination.open", null], ["session.describe", secretOf(1)],
      ["coordination.open", null], ["session.describe", secretOf(2)], ["project.status", secretOf(2)],
    ]);

    // A reloaded tab whose adopted binding was stale: neither it nor its replacement survives the failed confirmation.
    const { server, storage, locks, tabs, reads } = await reloadSetup();
    server.invalidate();
    onFirstConfirm(server, () => Promise.reject(new TypeError("Failed to fetch")));
    const reloaded = tabs.beginTabCoordination("account", "ada");
    expect((await failure(reads, reads.projectStatus(session, "alpha", undefined, reloaded))).reason).toBe("transport_failed");
    await flush();
    expect(storage!.map.has(KEY)).toBe(false);
    expect(locks!.held.size).toBe(0);
    await reads.projectStatus(session, "alpha", undefined, reloaded);
    expect(server.presented()).toEqual([
      ["coordination.renew", secretOf(7)], ["coordination.open", null], ["session.describe", secretOf(8)],
      ["coordination.open", null], ["session.describe", secretOf(9)], ["project.status", secretOf(9)],
    ]);
  });

  it("a sign-out during the confirmation of a renewed binding keeps nothing: one close, then a new sign-in opens its own", async () => {
    const { server, storage, locks, tabs, reads } = await reloadSetup();
    onFirstConfirm(server, call => held(call.init));
    const tab = tabs.beginTabCoordination("account", "ada");
    const read = failure(reads, reads.projectStatus(session, "alpha", undefined, tab));
    await waitForConfirm(server);
    tabs.endTabCoordination({ close: true });
    expect((await read).reason).toBe("coordination_ended");
    await flush();
    expect(storage!.map.has(KEY)).toBe(false);
    expect(locks!.held.size).toBe(0);
    expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["session.describe", secretOf(7)], ["coordination.close", secretOf(7)]]);
    expect(server.calls[2]!.headers.get("authorization")).toBeNull();

    await reads.projectStatus(session, "alpha", undefined, tabs.beginTabCoordination("account", "ada"));
    expect(server.presented().slice(3)).toEqual([["coordination.open", null], ["session.describe", secretOf(8)], ["project.status", secretOf(8)]]);
  });
});

describe("tab coordination: capacity after a binding", () => {
  const credentialOf = (mode: "token" | "open") => (mode === "token" ? installation : open);
  const ownerOf = (mode: "token" | "open") => (mode === "token" ? `token:Bearer ${INSTALLATION_TOKEN}` : "open");
  const unboundReads = (server: { presented(): ReadonlyArray<readonly [string, string | null]> }) =>
    server.presented().filter(([op, secret]) => !op.startsWith("coordination.") && secret === null);
  const capacityFailure = { status: 0, reason: "coordination_capacity", category: "unavailable", retry: "retry" };

  /** A reloaded installation tab whose stored binding (session 7) is still live and whose lock is free. */
  const installationReload = async (mode: "token" | "open") => {
    const storage = memoryStorage();
    storage.map.set(KEY, JSON.stringify({ v: 1, scope: mode, accountId: null, sessionId: sessionId(7), secret: secretOf(7), lock: "0".repeat(32) }));
    const context = await setup({ mode, storage, navigation: "reload" });
    context.server.sessions.set(secretOf(7), { id: sessionId(7), owner: ownerOf(mode), live: true });
    context.server.next = 8;
    return { ...context, credential: credentialOf(mode) };
  };

  for (const mode of ["token", "open"] as const) {
    it(`${mode}: after a stale read and a capacity refusal, no later read of the tab is unbound, and capacity recovers`, async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const { server, tabs, reads } = await setup({ mode });
      const credential = credentialOf(mode);
      const tab = tabs.beginTabCoordination(mode);
      await reads.projectStatus(credential, "alpha", undefined, tab);
      server.invalidate();
      server.capacity = false;
      expect((await failure(reads, reads.projectStatus(credential, "alpha", undefined, tab))).reason).toBe("coordination_lost");

      // The next, independent refresh: concurrent waiters inside the cool-down, then another refused open after it.
      const waiters = await Promise.allSettled([
        reads.listAllProjects(credential, undefined, tab), reads.projectStatus(credential, "alpha", undefined, tab), reads.projectWorktrees(credential, "alpha", undefined, tab),
      ]);
      for (const result of waiters) expect((result as PromiseRejectedResult).reason).toMatchObject(capacityFailure);
      now += 30_001;
      expect(await failure(reads, reads.projectWorktrees(credential, "alpha", undefined, tab))).toMatchObject(capacityFailure);
      expect(server.presented()).toEqual([
        ["coordination.open", null], ["project.status", secretOf(1)], ["project.status", secretOf(1)], ["coordination.open", null], ["coordination.open", null],
      ]);

      server.capacity = true;
      now += 30_001;
      await reads.projectStatus(credential, "alpha", undefined, tab);
      expect(server.presented().slice(5)).toEqual([["coordination.open", null], ["project.status", secretOf(2)]]);
      expect(unboundReads(server)).toEqual([]);
    });

    it(`${mode}: after a reload's stale renew and a capacity refusal, the next independent read is not unbound either`, async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const { server, tabs, reads, credential } = await installationReload(mode);
      server.invalidate();
      server.capacity = false;
      const tab = tabs.beginTabCoordination(mode);
      expect((await failure(reads, reads.projectStatus(credential, "alpha", undefined, tab))).reason).toBe("coordination_lost");
      expect(await failure(reads, reads.listAllProjects(credential, undefined, tab))).toMatchObject(capacityFailure);
      expect(await failure(reads, reads.projectWorktrees(credential, "alpha", undefined, tab))).toMatchObject(capacityFailure);
      expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["coordination.open", null], ["coordination.open", null]]);

      server.capacity = true;
      now += 30_001;
      await reads.projectStatus(credential, "alpha", undefined, tab);
      expect(server.presented().slice(3)).toEqual([["coordination.open", null], ["project.status", secretOf(8)]]);
      expect(unboundReads(server)).toEqual([]);
    });
  }

  it("a tab that never held a binding keeps the first-open capacity fallback for concurrent reads", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.capacity = false;
    const tab = tabs.beginTabCoordination("token");
    await Promise.all([reads.projectStatus(installation, "alpha", undefined, tab), reads.projectWorktrees(installation, "alpha", undefined, tab)]);
    expect(server.presented()).toEqual([["coordination.open", null], ["project.status", null], ["project.worktrees", null]]);
  });

  it("a renew of an adopted binding that fails transiently keeps it: the next read renews it again instead of opening another", async () => {
    const transient = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => refusal("unavailable", 503, "store_unavailable", "retry", "not_started"),
      () => refusal("outcome_unknown", 409, "outcome_unknown", "inspect_first", "unknown"),
    ];
    for (const answer of transient) {
      const { server, storage, locks, tabs, reads, credential } = await installationReload("token");
      let first = true;
      server.overrides.push(call => {
        if (call.op !== "coordination.renew" || !first) return undefined;
        first = false;
        return answer();
      });
      const tab = tabs.beginTabCoordination("token");
      const error = await failure(reads, reads.projectStatus(credential, "alpha", undefined, tab));
      expect(error.status).not.toBe(401);
      await flush();
      // The binding, its entry and its lock are kept; nothing was retried meanwhile.
      expect(JSON.parse(storage!.map.get(KEY)!)).toMatchObject({ scope: "token", sessionId: sessionId(7) });
      expect(locks!.held.has(`${LOCK_PREFIX}${"0".repeat(32)}`)).toBe(true);
      expect(server.ops()).toEqual(["coordination.renew"]);
      await reads.projectStatus(credential, "alpha", undefined, tab);
      expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["coordination.renew", secretOf(7)], ["project.status", secretOf(7)]]);
      expect(server.ops()).not.toContain("coordination.open");
    }
  });

  it("an adopted binding kept after a lost renew answer is closed by a sign-out with the credential that renewed it", async () => {
    const { server, storage, locks, tabs, reads, credential } = await installationReload("token");
    server.overrides.push(call => call.op === "coordination.renew" ? Promise.reject(new TypeError("Failed to fetch")) : undefined);
    const tab = tabs.beginTabCoordination("token");
    expect((await failure(reads, reads.projectStatus(credential, "alpha", undefined, tab))).reason).toBe("transport_failed");
    tabs.endTabCoordination({ close: true });
    const close = server.calls.at(-1)!;
    expect([close.op, close.headers.get("coordination-session"), close.headers.get("authorization")]).toEqual(["coordination.close", secretOf(7), `Bearer ${INSTALLATION_TOKEN}`]);
    expect(server.ops()).toEqual(["coordination.renew", "coordination.close"]);
    await flush();
    expect(storage!.map.size).toBe(0);
    expect(locks!.held.size).toBe(0);
  });

  it("a renew refused as a lost login or with another token does not keep the adopted binding", async () => {
    const { server, storage, tabs, reads, credential } = await installationReload("token");
    let first = true;
    server.overrides.push(call => {
      if (call.op !== "coordination.renew" || !first) return undefined;
      first = false;
      return refusal("unauthenticated", 401, "invalid_credential", "reauthenticate");
    });
    const tab = tabs.beginTabCoordination("token");
    expect((await failure(reads, reads.projectStatus(credential, "alpha", undefined, tab))).status).toBe(401);
    await flush();
    expect(storage!.map.has(KEY)).toBe(false);
    await reads.projectStatus(credential, "alpha", undefined, tab);
    expect(server.presented()).toEqual([["coordination.renew", secretOf(7)], ["coordination.open", null], ["project.status", secretOf(8)]]);

    // A binding kept after a transient failure is never presented with another token.
    const again = await installationReload("token");
    again.server.overrides.push(call => call.op === "coordination.renew" && call.headers.get("authorization") === `Bearer ${INSTALLATION_TOKEN}`
      ? Promise.reject(new TypeError("Failed to fetch")) : undefined);
    const other = again.tabs.beginTabCoordination("token");
    expect((await failure(again.reads, again.reads.projectStatus(credential, "alpha", undefined, other))).reason).toBe("transport_failed");
    await again.reads.projectStatus({ kind: "installation", token: OTHER_TOKEN }, "alpha", undefined, other);
    expect(again.server.presented()).toEqual([["coordination.renew", secretOf(7)], ["coordination.open", null], ["project.status", secretOf(8)]]);
  });
});

describe("tab coordination: project mutations and paged registrations (D3-3b)", () => {
  const scoped = (tabs: Tabs, mode: "account" | "token" | "open") =>
    mode === "account" ? tabs.beginTabCoordination("account", "ada") : tabs.beginTabCoordination(mode);
  const credentialOf = (mode: "account" | "token" | "open") => mode === "account" ? session : mode === "token" ? installation : open;
  const mutations = (server: Server) => server.ops().filter(op => op === "project.archive").length;

  it("presents the tab's binding with the original credential alone and the key in its header, and sends the mutation once", async () => {
    for (const mode of ["token", "account", "open"] as const) {
      const { server, tabs, reads } = await setup({ mode });
      const tab = scoped(tabs, mode);
      await expect(reads.projectMutation(credentialOf(mode), "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab })).resolves.toEqual(archived);
      expect(server.presented()).toEqual(mode === "account"
        ? [["coordination.open", null], ["session.describe", secretOf(1)], ["project.archive", secretOf(1)]]
        : [["coordination.open", null], ["project.archive", secretOf(1)]]);
      const call = server.calls.at(-1)!;
      expect(call.body).toBe(JSON.stringify(archiveInput));
      expect(call.headers.get("idempotency-key")).toBe(MUTATION_KEY);
      expect(call.headers.get("authorization")).toBe(mode === "token" ? `Bearer ${INSTALLATION_TOKEN}` : null);
      expect(call.init.credentials).toBe(mode === "account" ? "same-origin" : "omit");
      await flush();
      expect(mutations(server)).toBe(1);
    }
  });

  it("a stale refusal of a sent mutation discards the binding as coordination_lost with its released effect, and is never resent", async () => {
    for (const reason of ["invalid_coordination_session", "coordination_session_not_live", "coordination_session_changed"]) {
      for (const effect of ["not_started", "committed"]) {
        const { server, tabs, reads } = await setup({ mode: "token" });
        const tab = tabs.beginTabCoordination("token");
        await reads.projectStatus(installation, "alpha", undefined, tab);
        server.overrides.push(call => call.op === "project.archive" ? refusal("unauthenticated", 401, reason, "reauthenticate", effect) : undefined);
        const error = await failure(reads, reads.projectMutation(installation, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab }));
        // Retryable by the person, never a lost login, and never repeated by the client.
        expect([error.status, error.reason, error.category, error.retry, error.effect]).toEqual([0, "coordination_lost", "unavailable", "retry", effect]);
        await flush();
        expect(server.presented()).toEqual([["coordination.open", null], ["project.status", secretOf(1)], ["project.archive", secretOf(1)]]);
        // The next read opens a fresh session for itself; the mutation is not sent with it.
        await reads.projectStatus(installation, "alpha", undefined, tab);
        expect(server.presented().slice(3)).toEqual([["coordination.open", null], ["project.status", secretOf(2)]]);
        expect(mutations(server)).toBe(1);
      }
    }
  });

  it("a stale refusal of an account tab's mutation is not a lost login: the next read confirms a new binding for the same account", async () => {
    const { server, tabs, reads } = await setup({ mode: "account" });
    const tab = tabs.beginTabCoordination("account", "ada");
    await reads.projectStatus(session, "alpha", undefined, tab);
    server.invalidate();
    const error = await failure(reads, reads.projectMutation(session, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab }));
    expect([error.status, error.reason]).toEqual([0, "coordination_lost"]);
    await reads.projectStatus(session, "alpha", undefined, tab);
    expect(server.presented().slice(3)).toEqual([
      ["project.archive", secretOf(1)], ["coordination.open", null], ["session.describe", secretOf(2)], ["project.status", secretOf(2)],
    ]);
    expect(mutations(server)).toBe(1);
  });

  it("a mutation that shares a failed open with a read is never sent and carries none of the open's effect", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const gate = deferred<Response>();
    let opens = 0;
    server.overrides.push(call => call.op === "coordination.open" && opens++ === 0 ? held(call.init, gate.promise) : undefined);
    const tab = tabs.beginTabCoordination("token");
    const read = reads.projectStatus(installation, "alpha", undefined, tab);
    const write = reads.projectMutation(installation, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab });
    await flush();
    gate.resolve(refusal("outcome_unknown", 409, "coordination_outcome_unknown", "inspect_first", "unknown"));
    expect((await failure(reads, read)).reason).toBe("coordination_outcome_unknown");
    const error = await failure(reads, write);
    expect([error.status, error.reason, error.effect]).toEqual([409, "coordination_outcome_unknown", "not_started"]);
    expect(server.ops()).toEqual(["coordination.open"]);
    // Nothing is sent again on its own: a later read opens its own session, and the mutation stays unsent.
    await reads.projectStatus(installation, "alpha", undefined, tab);
    await flush();
    expect(server.ops()).toEqual(["coordination.open", "coordination.open", "project.status"]);
  });

  it("a sibling's lost login stops the reopen a mutation waits on and rejects it unsent with that refusal", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const tab = tabs.beginTabCoordination("token");
    await reads.projectStatus(installation, "alpha", undefined, tab);
    const gate = deferred<Response>();
    server.overrides.push(call => {
      if (call.op === "project.worktrees") return gate.promise;
      if (call.op === "project.list") return stale();
      if (call.op === "coordination.open") return held(call.init);
      return undefined;
    });
    const sibling = reads.projectWorktrees(installation, "alpha", undefined, tab);
    await flush();
    const reader = reads.listAllProjects(installation, undefined, tab);
    reader.catch(() => undefined);
    for (let i = 0; i < 50 && !server.ops().includes("coordination.open", 1); i++) await flush();
    const reopen = server.calls.at(-1)!;
    expect(reopen.op).toBe("coordination.open");
    const write = reads.projectMutation(installation, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab });
    write.catch(() => undefined);
    await flush();
    gate.resolve(refusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    const lost = await failure(reads, sibling);
    expect([lost.status, lost.reason, lost.effect]).toEqual([401, "invalid_credential", null]);
    await expect(write).rejects.toBe(lost);
    await expect(reader).rejects.toBe(lost);
    expect(reopen.init.signal?.aborted).toBe(true);
    expect(mutations(server)).toBe(0);
  });

  it("a mutation answered after the tab handle ended keeps the effect committed and delivers nothing", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    const gate = deferred<Response>();
    server.overrides.push(call => call.op === "project.archive" ? gate.promise : undefined);
    const tab = tabs.beginTabCoordination("token");
    const write = reads.projectMutation(installation, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab });
    for (let i = 0; i < 50 && !server.ops().includes("project.archive"); i++) await flush();
    tabs.endTabCoordination();
    gate.resolve(json(200, archived));
    const error = await failure(reads, write);
    expect([error.status, error.reason, error.effect]).toEqual([0, "coordination_ended", "committed"]);
    await flush();
    expect(server.ops()).toEqual(["coordination.open", "project.archive"]);
  });

  it("an account tab without capacity never sends a mutation unbound; a token tab that never held a binding sends it unbound once", async () => {
    const account = await setup({ mode: "account" });
    account.server.capacity = false;
    const refused = await failure(account.reads, account.reads.projectMutation(session, "project.archive", archiveInput,
      { idempotencyKey: MUTATION_KEY, tab: account.tabs.beginTabCoordination("account", "ada") }));
    expect([refused.status, refused.reason, refused.retry, refused.effect]).toEqual([0, "coordination_capacity", "retry", null]);
    expect(account.server.ops()).toEqual(["coordination.open"]);

    const token = await setup({ mode: "token" });
    token.server.capacity = false;
    await expect(token.reads.projectMutation(installation, "project.archive", archiveInput,
      { idempotencyKey: MUTATION_KEY, tab: token.tabs.beginTabCoordination("token") })).resolves.toEqual(archived);
    expect(token.server.presented()).toEqual([["coordination.open", null], ["project.archive", null]]);
  });

  it("a refresh after a mutation reads every registration page under the same binding and writes nothing more", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.statusPages = 2;
    const tab = tabs.beginTabCoordination("token");
    await reads.projectMutation(installation, "project.archive", archiveInput, { idempotencyKey: MUTATION_KEY, tab });
    const refreshed = await reads.projectRegistrations(installation, "alpha", { tab });
    expect(refreshed.registrations.map(entry => entry.registrationId)).toEqual(REGISTRATIONS.map(entry => entry.registrationId));
    expect(refreshed.registrationsTruncated).toBe(false);
    await flush();
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["project.archive", secretOf(1)], ["project.status", secretOf(1)], ["project.status", secretOf(1)],
    ]);
    expect(JSON.parse(server.calls[2]!.body)).toEqual({ projectId: "alpha", compact: false });
    expect(JSON.parse(server.calls[3]!.body)).toEqual({ projectId: "alpha", compact: false, afterRegistrationId: "r0015" });
    expect(mutations(server)).toBe(1);
  });

  it("restarts a paged registration read once from its first page after a stale refusal of a later page", async () => {
    const { server, tabs, reads } = await setup({ mode: "token" });
    server.statusPages = 2;
    server.overrides.push(call => {
      if (call.op === "project.status" && call.headers.get("coordination-session") === secretOf(1) && JSON.parse(call.body).afterRegistrationId) server.invalidate();
      return undefined;
    });
    const result = await reads.projectRegistrations(installation, "alpha", { tab: tabs.beginTabCoordination("token") });
    expect(result.registrations).toHaveLength(16);
    expect(server.presented()).toEqual([
      ["coordination.open", null], ["project.status", secretOf(1)], ["project.status", secretOf(1)],
      ["coordination.open", null], ["project.status", secretOf(2)], ["project.status", secretOf(2)],
    ]);
    expect(JSON.parse(server.calls[4]!.body)).toEqual({ projectId: "alpha", compact: false });
  });
});
