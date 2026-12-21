import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as contract from "@/shared/contracts/knowledge";
import { knowledgeAttachmentNames } from "@/shared/contracts/knowledge-attachment-operations";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { ControlService } from "@/server/control-service";
import { IdentityError, type AuthenticatedPrincipal } from "@/server/modules/identity";
import * as identityModule from "@/server/modules/identity";
import type { KnowledgeStore } from "./contracts";
import * as knowledgeModule from "./index";
import { KnowledgeError } from "./knowledge-error";
import { knowledgeFailure } from "./knowledge-failure";
import { LegacyKnowledgeContentService } from "./legacy-content-fixture";

/**
 * Retirement controls of the legacy Knowledge application (D3-3b). The
 * `/api/knowledge` envelope, `KnowledgeService.execute`, the legacy `/mcp`
 * Knowledge tools and their last three operations (`archive_project`,
 * `restore_project`, `link_runtime`) are gone. `project.archive`,
 * `project.restore`, `registration.attach` and `registration.move` replace
 * them on the operations surface, with their own suites. Historical records
 * are seeded only through the test-only fixtures, which no production file
 * imports. Transport refusal probes of the retired routes and tools belong to
 * the transport suites. The identity administration dispatcher, whose last
 * action `create-knowledge-project` is `project.create`, is gone with its
 * route; `IdentityService.createKnowledgeProject` stays for synthetic
 * sandboxes and fixtures.
 */

const RETIRED = ["archive_project", "restore_project", "link_runtime"];
const LEGACY_FIXTURES = /(?:^|\/)legacy-(?:content|attachment)-fixture(?:\.ts)?$/;
const actor = { principalId: "installation", principalKind: "installation", authenticationMethod: "installation_token" } as unknown as AuthenticatedPrincipal;

/** Any property read throws: a refusal that reaches a dependency fails the test. */
function untouchable<T>(name: string): T {
  return new Proxy({}, { get: (_target, key) => { throw new Error(`${name}.${String(key)} was touched`); } }) as T;
}

/** Production sources under `src`: no tests, no `*-fixture` modules and nothing under a `fixtures` directory. */
function productionSources(): string[] {
  const root = resolve("src");
  return readdirSync(root, { recursive: true })
    .filter((file): file is string => typeof file === "string" && /\.(?:ts|tsx|mts|cts|js|mjs)$/.test(file))
    .map(file => file.replaceAll("\\", "/"))
    .filter(file => !/\.test\.[cm]?[jt]sx?$/.test(file) && !/-fixture\.[cm]?[jt]sx?$/.test(file) && !file.split("/").includes("fixtures"))
    .map(file => resolve(root, file));
}

/** Literal module specifiers: static imports and re-exports, `import()` and `require()`. */
function specifiers(source: string): string[] {
  return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm)].map(match => match[1]!);
}

describe("legacy Knowledge retirement (D3-3b)", () => {
  it("removes the legacy envelope and its three operations from the shared contract", () => {
    for (const name of ["legacyKnowledgeSchemas", "isLegacyKnowledgeOperation", "LEGACY_KNOWLEDGE_REQUEST_BYTES"]) expect(name in contract, name).toBe(false);
    for (const name of RETIRED) expect(Object.prototype.hasOwnProperty.call(contract.knowledgeSchemas, name), name).toBe(false);
    // What remains is exactly the input contract the operations schemas extend, plus the retired project reads.
    const remaining = [...knowledgeContentNames, "create_thread", ...knowledgeAttachmentNames, "project", "projects"];
    expect(remaining).toHaveLength(34);
    expect(new Set(Object.keys(contract.knowledgeSchemas))).toEqual(new Set(remaining));
  });

  it("exports no legacy Knowledge application or fixture from the module index", () => {
    for (const name of ["KnowledgeService", "LegacyKnowledgeContentService", "KnowledgeAttachmentService"]) expect(name in knowledgeModule, name).toBe(false);
    // The remaining surfaces keep their error type and failure mapping.
    expect(knowledgeModule.KnowledgeError).toBe(KnowledgeError);
    expect(knowledgeModule.knowledgeFailure).toBe(knowledgeFailure);
  });

  it("leaves no Knowledge envelope or project lifecycle on the control service", () => {
    for (const name of ["executeKnowledge", "archiveKnowledgeProject", "restoreKnowledgeProject", "setKnowledgeProjectRuntimeLink", "requireKnowledge"]) {
      expect(name in ControlService.prototype, name).toBe(false);
    }
  });

  it("deletes the legacy service and the legacy /mcp Knowledge tool registration", () => {
    expect(existsSync(resolve("src/server/modules/knowledge/knowledge-service.ts"))).toBe(false);
    expect(existsSync(resolve("src/server/transports/mcp/knowledge-tools.ts"))).toBe(false);
    const runtime = readFileSync(resolve("src/server/transports/mcp/mcp-runtime.ts"), "utf8");
    expect(runtime).not.toMatch(/registerKnowledgeTools|knowledge-tools/);
  });

  it("deletes the identity administration dispatcher from the identity API and every production source", () => {
    expect("identityAdministration" in identityModule).toBe(false);
    expect(existsSync(resolve("src/server/modules/identity/identity-administration.ts"))).toBe(false);
    // The old dispatcher was `/api/identity/admin` in the HTTP server; no production source names or imports it.
    const sources = productionSources();
    expect(sources.length).toBeGreaterThan(100);
    const offenders = sources.filter(file => {
      const source = readFileSync(file, "utf8");
      return /\bidentityAdministration\b/.test(source) || specifiers(source).some(specifier => /(?:^|\/)identity-administration(?:\.ts)?$/.test(specifier));
    });
    expect(offenders).toEqual([]);
    // The project writer the synthetic sandbox and fixtures use is not part of the retirement.
    expect(typeof identityModule.IdentityService.prototype.createKnowledgeProject).toBe("function");
  });

  it("keeps the legacy seeding fixtures out of every production source", () => {
    const sources = productionSources();
    expect(sources.length).toBeGreaterThan(100);
    const offenders = sources.filter(file => specifiers(readFileSync(file, "utf8")).some(specifier => LEGACY_FIXTURES.test(specifier)));
    expect(offenders).toEqual([]);
  });

  it("gives the seeding fixture no envelope and keeps the released link authorization before any store access", () => {
    for (const name of ["execute", "dispatch"]) expect(name in LegacyKnowledgeContentService.prototype, name).toBe(false);
    const denied = new IdentityError("knowledge_forbidden", "denied");
    const identity = { authorizeKnowledge: vi.fn(), describeIdentity: vi.fn(), authorizeKnowledgeRuntimeLink: vi.fn((): void => { throw denied; }) };
    const changed = vi.fn();
    const seed = new LegacyKnowledgeContentService(untouchable<KnowledgeStore>("store"), identity as never,
      () => { throw new Error("clock touched"); }, () => { throw new Error("id touched"); }, changed);
    expect(() => seed.setRuntimeLink("project-a", null, 1, { idempotencyKey: "key" }, actor)).toThrow(denied);
    expect(identity.authorizeKnowledge).toHaveBeenCalledWith(actor, "project-a", "knowledge:write", { allowArchived: true });
    expect(identity.authorizeKnowledgeRuntimeLink).toHaveBeenCalledWith(actor);
    // A non-integer revision is refused after authorization and before the store.
    identity.authorizeKnowledgeRuntimeLink.mockImplementation(() => undefined);
    expect(() => seed.archiveProject("project-a", "1" as never, { idempotencyKey: "key" }, actor)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(changed).not.toHaveBeenCalled();
  });

  it("maps the remaining Knowledge failures without leaking identity details", () => {
    expect(knowledgeFailure(new KnowledgeError("not_found", "Missing."))).toEqual({ status: 404, body: { code: "not_found", error: "Missing." } });
    expect(knowledgeFailure(new KnowledgeError("revision_conflict", "Stale.", 3))).toEqual({ status: 409, body: { code: "revision_conflict", error: "Stale.", currentRevision: 3 } });
    expect(knowledgeFailure(new KnowledgeError("idempotency_conflict", "Reused."))).toMatchObject({ status: 409 });
    expect(knowledgeFailure(new KnowledgeError("limit_exceeded", "Large."))).toMatchObject({ status: 413 });
    expect(knowledgeFailure(new KnowledgeError("invalid_request", "Bad."))).toMatchObject({ status: 400 });
    expect(knowledgeFailure(new IdentityError("knowledge_forbidden", "secret detail"))).toEqual({ status: 403, body: { code: "knowledge_forbidden", error: "Knowledge access denied." } });
    expect(knowledgeFailure(new IdentityError("invalid_credential", "secret detail"))).toMatchObject({ status: 401, body: { error: "Knowledge access denied." } });
    expect(knowledgeFailure(new Error("internal detail"))).toEqual({ status: 500, body: { code: "internal_error", error: "Knowledge operation failed." } });
  });
});
