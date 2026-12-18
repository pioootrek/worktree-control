import * as fs from "node:fs";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProviderCommandArgs, parseProviderArguments, providerCommandFromArgs, readProviderStdin } from "./auth-provider-input";
import { FileProviderConfiguration, decodeProviderJson } from "../server/authentication-provider-configuration";
import { parseProviderAdminCommand } from "../server/modules/authentication";
import { readPrivateBoundedFile } from "../server/private-storage";

// A spyable namespace, so a refusal can prove it never touched a private input file.
vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));

const roots: string[] = [];
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "provider-input-")); roots.push(root);
  const entry = join(root, "provider.mjs"); writeFileSync(entry, "throw new Error('MUST_NOT_IMPORT_CONFIGURE');", { mode: 0o600 });
  const path = join(root, "authentication-provider.json"), file = new FileProviderConfiguration(path);
  const input = { module: entry, origin: "https://controller.test", signingSecret: { kind: "generate" as const } };
  return { root, entry, path, file, input };
};
const configuration = { module: "/opt/provider/better-auth.mjs", origin: "https://controller.test", signingSecret: { kind: "generate" } };
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("protected provider input", () => {
  it.each([
    ["provider", "status", "--data-dir", "/tmp/a", "--data-dir", "/tmp/b"],
    ["provider", "status", "--state-dir", "/tmp/a", "--state-dir", "/tmp/b"],
    ["provider", "status", "--unknown"], ["provider", "configure"],
    ["provider", "configure", "--input-stdin", "--input-stdin"],
    ["provider", "configure", "--input-file", "--input-stdin"],
    ["provider", "configure", "--input-file", "/tmp/a", "--input-stdin"],
    ["provider", "owner", "create", "--principal-id", "chosen"],
    ["provider", "enroll", "--input-stdin"], ["provider", "status", "--input-stdin"],
    ["provider", "recover", "--principal-id", "p", "--input-stdin", "--role", "owner"],
    ["--data-dir", "/tmp/a", "--data-dir", "/tmp/b", "provider", "status"],
    ["--state-dir", "/tmp/a", "provider", "status", "--state-dir", "/tmp/b"],
  ])("rejects raw flags before reading sensitive bytes %j", (...args) => {
    expect(() => parseProviderArguments(args)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  });

  it("recognizes global paths before the provider family without dropping raw validation", () => {
    const args = ["--data-dir", "/private/data", "provider", "status", "--state-dir", "/private/state"];
    expect(isProviderCommandArgs(args)).toBe(true);
    expect(parseProviderArguments(args)).toMatchObject({ action: "status", dataDir: "/private/data", stateDir: "/private/state" });
    expect(isProviderCommandArgs(["mode", "set", "provider"])).toBe(false);
    expect(isProviderCommandArgs(["status", "--data-dir", "provider"])).toBe(false);
  });

  it("reads one bounded strict UTF-8 JSON value and rejects injected IPC authority", async () => {
    const input = configuration;
    expect(await providerCommandFromArgs(["provider", "configure", "--input-stdin"],
      Readable.from([Buffer.from(JSON.stringify(input))]))).toEqual({ command: "auth-provider", action: "configure", input });
    await expect(providerCommandFromArgs(["provider", "configure", "--principal-id", "p", "--input-stdin"],
      Readable.from([Buffer.from(JSON.stringify(input))]))).rejects.toMatchObject({ code: "invalid_input" });
    for (const bytes of [Buffer.from("{}{}"), Buffer.from([0xff]), Buffer.alloc(8193, 32)]) {
      expect(() => decodeProviderJson(bytes)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
    }
    for (const extra of ["actor", "role", "subject", "faultInjection", "credentialId", "mode", "principalId"]) {
      expect(() => parseProviderAdminCommand({ command: "auth-provider", action: "configure", input, [extra]: "sentinel" }))
        .toThrowError(expect.objectContaining({ code: "invalid_input" }));
      expect(() => parseProviderAdminCommand({ command: "auth-provider", action: "configure", input: { ...input, [extra]: "sentinel" } }))
        .toThrowError(expect.objectContaining({ code: "invalid_input" }));
    }
    const held = new PassThrough();
    await expect(readProviderStdin(held, 5)).rejects.toMatchObject({ code: "invalid_input" });
    expect(held.listenerCount("data")).toBe(0); held.destroy();
  });

  it("refuses terminal stdin before reading any sensitive bytes", async () => {
    let reads = 0;
    const terminal = Object.assign(new Readable({ read() { reads++; } }), { isTTY: true });
    try {
      await expect(providerCommandFromArgs(["provider", "configure", "--input-stdin"], terminal))
        .rejects.toMatchObject({ code: "invalid_input" });
      expect(reads).toBe(0);
      expect(terminal.listenerCount("data")).toBe(0);
      expect(terminal.readableFlowing).toBeNull();
    } finally { terminal.destroy(); }
  });

  it("refuses parent traversal that hides a symlink before private-file validation", async () => {
    const { root } = fixture();
    const privateRoot = join(root, "private"), otherRoot = join(root, "other");
    mkdirSync(privateRoot, { mode: 0o700 }); mkdirSync(otherRoot, { mode: 0o700 });
    mkdirSync(join(otherRoot, "dir"), { mode: 0o700 }); mkdirSync(join(otherRoot, ".git"));
    writeFileSync(join(privateRoot, "input.json"), "{}", { mode: 0o600 });
    // A valid configuration body, so only the private-file check can refuse it.
    writeFileSync(join(otherRoot, "input.json"), JSON.stringify({ ...configuration, module: "/opt/sentinel-hidden-by-alias.mjs" }), { mode: 0o600 });
    symlinkSync(join(otherRoot, "dir"), join(privateRoot, "link"));
    const path = `${privateRoot}/link/../input.json`;
    expect(readFileSync(path, "utf8")).toContain("sentinel-hidden-by-alias");
    expect(() => readPrivateBoundedFile(path, 8192)).toThrow();
    await expect(providerCommandFromArgs(["provider", "configure", "--input-file", path]))
      .rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses unsafe private files and never repairs their permissions", () => {
    const { root } = fixture(), path = join(root, "input.json");
    writeFileSync(path, "{}", { mode: 0o600 });
    expect(readPrivateBoundedFile(path, 8192).toString()).toBe("{}");
    chmodSync(path, 0o644); expect(() => readPrivateBoundedFile(path, 8192)).toThrow();
    chmodSync(path, 0o600); linkSync(path, join(root, "hardlink")); expect(() => readPrivateBoundedFile(path, 8192)).toThrow();
    const link = join(root, "link"); symlinkSync(path, link); expect(() => readPrivateBoundedFile(link, 8192)).toThrow();
    expect(() => readPrivateBoundedFile(root, 8192)).toThrow();
    const dir = join(root, "git"); mkdirSync(dir, { mode: 0o700 }); mkdirSync(join(dir, ".git"));
    const secret = join(dir, "secret"); writeFileSync(secret, "{}", { mode: 0o600 });
    expect(() => readPrivateBoundedFile(secret, 8192)).toThrow();
    const alias = join(root, "alias"); symlinkSync(dir, alias); expect(() => readPrivateBoundedFile(join(alias, "secret"), 8192)).toThrow();
  });

  it("configures without importing code, preserves material and refuses lost-material generation", () => {
    const f = fixture(); f.file.configure(f.input, false);
    const original = f.file.read()!;
    expect(Buffer.from(original.secret, "base64url")).toHaveLength(32);
    expect(() => f.file.configure(f.input, false)).toThrowError(expect.objectContaining({ code: "configuration_secret_preservation_required" }));
    f.file.configure({ ...f.input, origin: "https://other.test", signingSecret: { kind: "preserve" } }, true);
    expect(f.file.read()!.secret).toBe(original.secret);
    expect(() => f.file.configure({ ...f.input, signingSecret: { kind: "supplied", value: Buffer.alloc(32, 3).toString("base64url") } }, true)).toThrow();
    rmSync(f.path);
    expect(() => f.file.configure(f.input, true)).toThrowError(expect.objectContaining({ code: "configuration_restore_required" }));
    expect(f.file.read()).toBeNull();
  });

  it.each(["better-auth", "./relative.mjs", "https://remote.test/module", "file:///tmp/provider.mjs?secret=x", "file:///tmp/provider.mjs#fragment"])("refuses module %s", module => {
    const f = fixture(); expect(() => f.file.configure({ ...f.input, module }, false)).toThrow();
  });
  it.each(["http://controller.test", "https://user:password@controller.test", "https://controller.test/path", "https://controller.test/?x=y", "https://controller.test/#fragment"])("refuses origin %s", origin => {
    const f = fixture(); expect(() => f.file.configure({ ...f.input, origin }, false)).toThrow();
  });
  it.each(["a", "x".repeat(42), `${Buffer.alloc(32).toString("base64url")}=`, "+".repeat(43)])("refuses malformed supplied material %s", value => {
    const f = fixture(); expect(() => f.file.configure({ ...f.input, signingSecret: { kind: "supplied", value } }, false)).toThrow();
  });
  it("refuses an unsafe existing configuration instead of rotating or chmodding it", () => {
    const f = fixture(); f.file.configure(f.input, false); const before = readFileSync(f.path);
    chmodSync(f.path, 0o644);
    expect(() => f.file.configure({ ...f.input, signingSecret: { kind: "preserve" } }, false)).toThrow();
    expect(readFileSync(f.path)).toEqual(before);
  });
});

describe("retired provider account actions (D3-1a)", () => {
  it.each([
    ["provider", "owner", "create"],
    ["provider", "human", "create"], ["provider", "human", "list"], ["provider", "human", "list", "--limit", "2"],
    ["provider", "human", "disable", "--principal-id", "p"],
  ])("refuses %j as an unknown action before reading input or taking ownership", (...args) => {
    expect(() => parseProviderArguments(args)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  });

  it.each([
    { command: "auth-provider", action: "owner-create" },
    { command: "auth-provider", action: "human-create" },
    { command: "auth-provider", action: "human-list", input: { limit: 20 } },
    { command: "auth-provider", action: "human-disable", principalId: "p" },
  ])("refuses the retired protected body %j at the shared parser (CLI, admin socket and offline alike)", body => {
    expect(() => parseProviderAdminCommand(body)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  });
});


describe("retired provider access actions (D3-1b, dispositions 11.29 to 11.34)", () => {
  const knowledge = { principalId: "p", scope: { kind: "knowledge-project", id: "k" }, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 };
  const runtime = { principalId: "p", scope: { kind: "runtime-project", id: "r" }, role: "reader", permissions: ["projects:read"], expectedRevision: 0 };
  const revoke = (scope: unknown) => ({ principalId: "p", scope, expectedRevision: 1 });
  const cases: Array<{ args: string[]; body?: unknown }> = [
    { args: ["provider", "knowledge-access", "list", "--principal-id", "p"] },
    { args: ["provider", "knowledge-access", "list", "--principal-id", "p", "--limit", "2", "--after", "q"] },
    { args: ["provider", "knowledge-access", "set", "--input-stdin"], body: knowledge },
    { args: ["provider", "knowledge-access", "revoke", "--input-stdin"], body: revoke(knowledge.scope) },
    { args: ["provider", "runtime-access", "list", "--principal-id", "p"] },
    { args: ["provider", "runtime-access", "set", "--input-stdin"], body: runtime },
    { args: ["provider", "runtime-access", "revoke", "--input-stdin"], body: revoke(runtime.scope) },
    { args: ["provider", "knowledge-access-set", "--input-stdin"], body: knowledge },
    { args: ["provider", "runtime-access-list", "--principal-id", "p"] },
    { args: ["provider", "role", "grant", "--input-stdin"], body: runtime },
    { args: ["provider", "role", "list", "--principal-id", "p"] },
  ];
  it.each(cases)("refuses $args as an unknown action before reading input or taking ownership", async ({ args, body }) => {
    expect(() => parseProviderArguments(args)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
    let reads = 0;
    const input = new Readable({ read() { reads++; this.push(JSON.stringify(body ?? {})); this.push(null); } });
    try {
      await expect(providerCommandFromArgs(args, input)).rejects.toMatchObject({ code: "invalid_input" });
      expect(reads).toBe(0);
      expect(input.listenerCount("data")).toBe(0);
    } finally { input.destroy(); }
  });

  it.each([
    { command: "auth-provider", action: "knowledge-access-list", input: { principalId: "p", limit: 20 } },
    { command: "auth-provider", action: "knowledge-access-set", input: knowledge },
    { command: "auth-provider", action: "knowledge-access-revoke", input: revoke(knowledge.scope) },
    { command: "auth-provider", action: "runtime-access-list", input: { principalId: "p", limit: 20 } },
    { command: "auth-provider", action: "runtime-access-set", input: runtime },
    { command: "auth-provider", action: "runtime-access-revoke", input: revoke(runtime.scope) },
    { command: "auth-provider", action: "role-grant", input: runtime },
    { command: "auth-provider", action: "knowledge-access", input: knowledge },
  ])("refuses the retired or alias body %j at the shared parser (CLI, admin socket and offline alike)", body => {
    expect(() => parseProviderAdminCommand(body)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  });
});

describe("retired provider enrollment and recovery (D3-1d)", () => {
  const enrollment = { email: "owner@fixture.invalid", name: "Owner", password: "password-sentinel-123" };
  const recovery = { newPassword: "fixture-private-recovery-password" };
  /** The former CLI forms, each with input its retired action accepted, and the aliases that must not exist. */
  const cases: Array<{ args: string[]; body: unknown }> = [
    { args: ["provider", "enroll", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "--principal-id", "p", "--input-stdin"], body: recovery },
    { args: ["provider", "recover", "--principal-id", "p", "--input-stdin"], body: { ...recovery, factors: "preserve" } },
    { args: ["provider", "recover", "--principal-id", "p", "--input-stdin"], body: { ...recovery, factors: "reset" } },
    { args: ["--data-dir", "/private/data", "provider", "enroll", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "--input-stdin", "--principal-id", "p", "--state-dir", "/private/state"], body: recovery },
    { args: ["provider", "enroll", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "--input-stdin"], body: recovery },
    { args: ["provider", "enroll", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "p", "--input-stdin"], body: recovery },
    { args: ["provider", "account", "enroll", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "account", "recover", "p", "--input-stdin"], body: recovery },
    { args: ["provider", "enrollment", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "recovery", "--principal-id", "p", "--input-stdin"], body: recovery },
    { args: ["provider", "enrol", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "account.enroll", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "account.recover", "--principal-id", "p", "--input-stdin"], body: recovery },
  ];
  it.each(cases)("refuses $args as an unknown action before reading stdin", async ({ args, body }) => {
    expect(isProviderCommandArgs(args)).toBe(true);
    expect(() => parseProviderArguments(args)).toThrowError(expect.objectContaining({ name: "ProviderAdminError", code: "invalid_input" }));
    let reads = 0;
    const input = new Readable({ read() { reads++; this.push(JSON.stringify(body)); this.push(null); } });
    try {
      await expect(providerCommandFromArgs(args, input)).rejects.toMatchObject({ name: "ProviderAdminError", code: "invalid_input" });
      expect(reads).toBe(0);
      expect(input.listenerCount("data")).toBe(0);
      expect(input.readableFlowing).toBeNull();
    } finally { input.destroy(); }
  });

  it.each([
    { action: "enroll", body: enrollment, principal: true }, { action: "recover", body: recovery, principal: true },
    { action: "recover", body: { ...recovery, factors: "reset" }, principal: true },
    { action: "enroll", body: enrollment, principal: false }, { action: "recover", body: recovery, principal: false },
  ])("refuses $action --input-file before touching the private file (principal $principal)", async ({ action, body, principal }) => {
    const { root } = fixture(), path = join(root, "input.json");
    writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
    // The file itself is readable: only the action refuses it.
    expect(decodeProviderJson(readPrivateBoundedFile(path, 8192))).toEqual(body);
    const lstat = vi.spyOn(fs, "lstatSync"), open = vi.spyOn(fs, "openSync");
    const touched = () => [...lstat.mock.calls, ...open.mock.calls].filter(([target]) => target === path).length;
    await expect(providerCommandFromArgs(["provider", action, ...(principal ? ["--principal-id", "p"] : []), "--input-file", path]))
      .rejects.toMatchObject({ name: "ProviderAdminError", code: "invalid_input" });
    expect(touched()).toBe(0);
    // Positive control: the same spies observe the retained configure reading its private file.
    writeFileSync(path, JSON.stringify(configuration), { mode: 0o600 });
    expect(await providerCommandFromArgs(["provider", "configure", "--input-file", path])).toEqual({ command: "auth-provider", action: "configure", input: configuration });
    expect(touched()).toBeGreaterThan(0);
  });

  it("still reads stdin for configure and keeps status free of input (positive controls)", async () => {
    let reads = 0;
    const input = new Readable({ read() { reads++; this.push(JSON.stringify(configuration)); this.push(null); } });
    expect(await providerCommandFromArgs(["provider", "configure", "--input-stdin"], input)).toEqual({ command: "auth-provider", action: "configure", input: configuration });
    expect(reads).toBeGreaterThan(0);
    expect(await providerCommandFromArgs(["provider", "status", "--principal-id", "p"])).toEqual({ command: "auth-provider", action: "status", principalId: "p" });
    expect(() => parseProviderArguments(["provider", "status", "--input-stdin"])).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  });

  it.each([
    { command: "auth-provider", action: "enroll", principalId: "p", input: enrollment },
    { command: "auth-provider", action: "recover", principalId: "p", input: recovery },
    { command: "auth-provider", action: "recover", principalId: "p", input: { ...recovery, factors: "preserve" } },
    { command: "auth-provider", action: "recover", principalId: "p", input: { ...recovery, factors: "reset" } },
    { command: "auth-provider", action: "enroll", principalId: "p" },
    { command: "auth-provider", action: "recover", principalId: "p" },
    { command: "auth-provider", action: "enroll", input: { accountId: "p", ...enrollment } },
    { command: "auth-provider", action: "recover", input: { accountId: "p", ...recovery } },
    { command: "auth-provider", action: "account.enroll", input: { accountId: "p", ...enrollment } },
    { command: "auth-provider", action: "account.recover", input: { accountId: "p", ...recovery } },
    { command: "auth-provider", action: "account-enroll", principalId: "p", input: enrollment },
    { command: "auth-provider", action: "account-recover", principalId: "p", input: recovery },
  ])("refuses the retired or alias body %j at the shared parser (CLI, admin socket and offline alike)", body => {
    expect(() => parseProviderAdminCommand(body)).toThrowError(expect.objectContaining({ name: "ProviderAdminError", code: "invalid_input" }));
  });
});
