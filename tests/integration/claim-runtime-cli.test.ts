// test-tier: heavy (child processes)
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { readOperatorSession } from "../../src/cli/coordination-file";
import type { ClaimResults } from "../../src/shared/contracts/claims";
import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import {
  endpointIdentity, endpointUnavailable, startControllerFixture, waitFor, type ControllerFixture, type FixtureProject,
} from "../support/controller-fixture";

/** The part of one `project.status` registration this file reads, as the bound operator session sees it. */
interface RegistrationState {
  registrationId: string; phase: string; worktreePath: string | null;
  claim: "none" | "own" | "other"; claimWorktreePath?: string;
  ownClaim?: { claimId: string; worktreePath: string; expiresAt: string };
}

/**
 * Signal 0 only: an existence probe that delivers nothing. This file never sends a real signal to a PID read from
 * fixture evidence, which the system may have reused; the fixture's own shutdown owns every stop.
 */
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exited = (pid: number, timeoutMs = 10_000) =>
  waitFor(() => (alive(pid) ? null : true), timeoutMs, () => `Process ${pid} outlived its stop.`);

/**
 * D3-5 joint cutover, sequences 1 and 4 (and the switch of 2) on the real online CLI: the built `dist/cli` talks to the
 * fixture's controller over its private socket, with the operator coordination session that `session open` saved.
 * Ordinary claim and runtime verbs and `projects status` present that session; `force-stop` and `force-release` are
 * sent unbound.
 */
describe("claims and runtime through the online CLI (D3-5)", () => {
  let fixture: ControllerFixture | undefined;
  const printed: string[] = [];

  afterEach(async () => {
    const f = fixture; fixture = undefined;
    printed.splice(0);
    if (!f) return;
    let pids: number[] = [], evidenceRead = true, closeError: unknown;
    try {
      // Every server process this file could have started, read before close() removes the worktrees.
      try { pids = (await Promise.all(f.projects.flatMap(project => [f.ownedPids(project), f.ownedPids(project, project.alternate)]))).flat(); }
      catch { evidenceRead = false; }
      // A session left open by a failed test is closed online; its claim then ends with the fixture. A file that cannot
      // be read is still offered to `session close`, which refuses it harmlessly.
      let saved = true;
      try { saved = readOperatorSession(f.paths.state) !== null; } catch { /* unreadable: try the close anyway */ }
      if (saved) await f.cliResult(["session", "close"]).catch(() => undefined);
    } finally {
      // Always: the controller's shutdown stops its managed servers (`processes.stopAll`).
      try { await f.close(); } catch (error) { closeError = error; }
    }
    // Bounded existence checks after the fixture's shutdown; a remaining PID fails the test and is never signalled.
    const survivors: number[] = [];
    for (const pid of pids) { try { await exited(pid, 5_000); } catch { survivors.push(pid); } }
    if (closeError !== undefined) throw closeError;
    if (!evidenceRead) throw new Error("Fixture process evidence was unreadable; managed server shutdown is unconfirmed.");
    if (survivors.length > 0) throw new Error(`Managed server processes remained after the fixture closed: ${survivors.join(", ")}.`);
  });

  /** One CLI command that must succeed, parsed; every output is kept for the secret check. */
  const cli = async <T>(args: string[]): Promise<T> => {
    const result = await fixture!.cliResult(args);
    printed.push(result.stdout, result.stderr);
    if (result.code !== 0) throw new Error(`${args.slice(0, 2).join(" ")} exited ${String(result.code ?? result.signal)}: ${result.stderr.trim()}`);
    return JSON.parse(result.stdout) as T;
  };
  const key = () => ["--idempotency-key", randomUUID()];
  const state = async (project: FixtureProject): Promise<RegistrationState> => {
    const status = await cli<{ registrations: RegistrationState[] }>(["projects", "status", project.projectId]);
    const registration = status.registrations.find(item => item.registrationId === project.id);
    if (!registration) throw new Error(`project.status did not list registration ${project.name}.`);
    return registration;
  };
  const runtime = (verb: "start" | "restart" | "stop" | "switch" | "force-stop", project: FixtureProject, worktreePath?: string) =>
    cli<RuntimeReceipt>(["runtime", verb, project.id, ...(worktreePath ? ["--worktree", worktreePath] : []), ...key()]);
  /** The whole saved secret, compared as a boolean so that no assertion message can show it. */
  const secretPrinted = (secret: string) => printed.some(text => text.includes(secret));
  const savedSecret = () => {
    const secret = readOperatorSession(fixture!.paths.state)?.secret;
    if (typeof secret !== "string" || secret.length === 0) throw new Error("No operator session is saved.");
    return secret;
  };

  it("acquires without starting, keeps the claim across start, restart and stop, and a release leaves the server running", async () => {
    fixture = await startControllerFixture(1);
    const [project] = fixture.projects as [FixtureProject];

    const session = await cli<{ sessionId: string; expiresAt: string }>(["session", "open"]);
    expect(readOperatorSession(fixture.paths.state)?.sessionId).toBe(session.sessionId);
    const secret = savedSecret();
    const claim = await cli<ClaimResults["claim.acquire"]>(["claim", "acquire", project.id, "--worktree", project.main, ...key()]);
    expect(claim).toMatchObject({ registrationId: project.id, worktreePath: project.main });
    const owned = { claim: "own", claimWorktreePath: project.main, ownClaim: { claimId: claim.claimId, worktreePath: project.main } };

    // The acquisition alone starts nothing.
    expect(await state(project)).toMatchObject({ phase: "stopped", ...owned });
    expect(await fixture.ownedPids(project)).toEqual([]);
    await endpointUnavailable(project, 1_000);

    expect(await runtime("start", project, project.main)).toMatchObject({
      registrationId: project.id, action: "start", outcome: "completed", runtime: { phase: "running", worktreePath: project.main } });
    const first = await endpointIdentity(project, `${project.name}:main`);
    expect(await fixture.ownedPids(project)).toEqual([first.pid]);
    expect(await state(project)).toMatchObject({ phase: "running", ...owned });

    expect(await runtime("restart", project)).toMatchObject({ action: "restart", outcome: "completed", runtime: { phase: "running", worktreePath: project.main } });
    const second = await endpointIdentity(project, `${project.name}:main`);
    expect(second.boot).not.toBe(first.boot);
    await exited(first.pid);
    expect(await fixture.ownedPids(project)).toEqual([first.pid, second.pid]);
    expect(await state(project)).toMatchObject({ phase: "running", ...owned });

    expect(await runtime("stop", project)).toMatchObject({ action: "stop", outcome: "completed", runtime: { phase: "stopped" } });
    await endpointUnavailable(project);
    await exited(second.pid);
    expect(await state(project)).toMatchObject({ phase: "stopped", ...owned });

    // Start again, then release while it runs: the server keeps running and the slot is empty.
    await runtime("start", project, project.main);
    const third = await endpointIdentity(project, `${project.name}:main`);
    expect(await cli<ClaimResults["claim.release"]>(["claim", "release", project.id, "--claim-id", claim.claimId, ...key()]))
      .toEqual({ registrationId: project.id, claimId: claim.claimId, released: true });
    expect(await state(project)).toMatchObject({ phase: "running", worktreePath: project.main, claim: "none" });
    expect(await endpointIdentity(project)).toEqual(third);
    expect(alive(third.pid)).toBe(true);

    expect(await cli<{ sessionId: string }>(["session", "close"])).toMatchObject({ sessionId: session.sessionId });
    expect(readOperatorSession(fixture.paths.state)).toBeNull();
    // Closing the session preserves the server.
    expect(await endpointIdentity(project)).toEqual(third);
    expect(secretPrinted(secret)).toBe(false);
  });

  it("a switch moves the holder's claim; force-stop leaves the claim and force-release leaves the process", async () => {
    fixture = await startControllerFixture(1);
    const [project] = fixture.projects as [FixtureProject];

    await cli(["session", "open"]);
    const secret = savedSecret();
    const claim = await cli<ClaimResults["claim.acquire"]>(["claim", "acquire", project.id, "--worktree", project.main, ...key()]);
    await runtime("start", project, project.main);
    const main = await endpointIdentity(project, `${project.name}:main`);

    // Switch as the holder: the claim follows the worktree, with the same claim ID.
    expect(await runtime("switch", project, project.alternate)).toMatchObject({
      action: "switch", outcome: "completed", runtime: { phase: "running", worktreePath: project.alternate } });
    const alternate = await endpointIdentity(project, `${project.name}:alternate`);
    await exited(main.pid);
    const moved = { claim: "own", claimWorktreePath: project.alternate, ownClaim: { claimId: claim.claimId, worktreePath: project.alternate } };
    expect(await state(project)).toMatchObject({ phase: "running", worktreePath: project.alternate, ...moved });

    // Force stop, unbound: the process ends, the claim stays with its holder.
    expect(await runtime("force-stop", project)).toMatchObject({
      registrationId: project.id, action: "force_stop", outcome: "completed", runtime: { phase: "stopped" } });
    await endpointUnavailable(project);
    await exited(alternate.pid);
    expect(await state(project)).toMatchObject({ phase: "stopped", ...moved });
    expect(await cli<ClaimResults["claim.renew"]>(["claim", "renew", project.id, "--claim-id", claim.claimId, ...key()]))
      .toMatchObject({ registrationId: project.id, claimId: claim.claimId, worktreePath: project.alternate });

    // The holder starts again, then a force release, unbound: the claim ends, the process keeps running.
    await runtime("start", project, project.alternate);
    const running = await endpointIdentity(project, `${project.name}:alternate`);
    expect(await cli<ClaimResults["claim.force_release"]>(["claim", "force-release", project.id, "--claim-id", claim.claimId, ...key()]))
      .toEqual({ registrationId: project.id, claimId: claim.claimId, released: true });
    expect(await state(project)).toMatchObject({ phase: "running", worktreePath: project.alternate, claim: "none" });
    expect(await endpointIdentity(project)).toEqual(running);
    expect(alive(running.pid)).toBe(true);

    // The former holder no longer holds it: a renewal is refused and prints nothing on standard output.
    const renewal = await fixture.cliResult(["claim", "renew", project.id, "--claim-id", claim.claimId, ...key()]);
    printed.push(renewal.stdout, renewal.stderr);
    expect(renewal.code).toBe(1);
    expect(renewal.stdout).toBe("");
    expect(JSON.parse(renewal.stderr.trim())).toMatchObject({ error: { category: expect.any(String) } });
    expect(await endpointIdentity(project)).toEqual(running);
    expect(secretPrinted(secret)).toBe(false);
  });
});
