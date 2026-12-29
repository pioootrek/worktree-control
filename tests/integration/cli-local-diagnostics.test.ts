// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { startControllerFixture, type ControllerFixture } from "../support/controller-fixture";

const exec = promisify(execFile);
const cli = resolve("dist/cli/index.js");

/** `doctor`, `config mcp` and `service url` are the local operator's: no token opens them, and none is repeated by them. */
describe("local diagnostics of the built CLI", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("read a token and an open installation without a token and ignore any supplied one and a foreign access record", async () => {
    const f = fixture = await startControllerFixture(1);
    const home = join(f.paths.base, "home"); await mkdir(home, { mode: 0o700 });
    const foreign = `wsi_${randomUUID()}_${randomBytes(32).toString("hex")}`, pairing = randomBytes(32).toString("hex");
    // The environment is written out: the fixture's own CLI helpers supply the installation token.
    const run = async (args: string[], credential: Record<string, string> = {}) => {
      const outcome = await exec(process.execPath, [cli, ...args, "--data-dir", f.paths.data, "--state-dir", f.paths.state],
        { env: { NODE_ENV: "test", HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8", ...credential }, timeout: 20_000 })
        .then(({ stdout, stderr }) => ({ code: 0 as unknown, stdout, stderr }), (error: { code?: unknown; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
      for (const [name, secret] of Object.entries({ installation: f.installationToken, foreign, pairing })) {
        expect(`${outcome.stdout}${outcome.stderr}`.includes(secret), `${args.join(" ")} repeated the ${name} credential.`).toBe(false);
      }
      return outcome;
    };
    const credentials: Record<string, string>[] = [{}, { WORKTREE_CONTROL_TOKEN: f.installationToken }, { WORKTREE_CONTROL_TOKEN: foreign }, { WORKTREE_SWITCHER_TOKEN: foreign }];
    const healthy = async (reads: "controller" | "offline", credential?: Record<string, string>) => {
      const doctor = await run(["doctor"], credential);
      expect(doctor.code, doctor.stdout).toBe(0);
      expect(doctor.stdout.split("\n")).toEqual(expect.arrayContaining([`OK  Application state (${reads}); registered projects: 1`, "Worktree Control is ready."]));
    };
    const configuration = async (credential?: Record<string, string>) => {
      const printed = await run(["config", "mcp", "--mcp-port", "47999"], credential);
      expect(printed.code, printed.stderr).toBe(0);
      return JSON.parse(printed.stdout) as unknown;
    };
    /** What an older release left behind: no mode, a pairing token in the link, and a PID some other live process has now. */
    const leaveOldRecord = () => writeFile(join(f.paths.state, "service-access.json"), JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z",
      version: "0.1.0", dashboardEndpoint: "http://127.0.0.1:1", mcpEndpoint: null, accessUrl: `http://127.0.0.1:1/#token=${pairing}`, logDirectory: join(f.paths.state, "logs") }), { mode: 0o600 });

    const expected = (mode: "token" | "open") => ({ url: "http://127.0.0.1:47999/mcp/operations",
      ...(mode === "token" ? { headers: { Authorization: expect.stringMatching(/^Bearer <[^<>]+>$/) } } : {}) });
    /** The lock alone says who runs. The one command that reads the record refuses this one (its secret is checked in run). */
    const withOldRecord = async (reads: "controller" | "offline", mode: "token" | "open") => {
      await leaveOldRecord();
      await healthy(reads);
      expect(await configuration()).toEqual(expected(mode));
      expect(await run(["service", "url"])).toMatchObject({ code: 1, stdout: "" });
    };

    for (const mode of ["token", "open"] as const) {
      if (mode === "open") { await f.cli(["auth", "mode", "set", "open"]); await f.restart(); }
      for (const credential of credentials) {
        await healthy("controller", credential);
        expect(await configuration(credential)).toEqual(expected(mode));
      }
      expect(await run(["service", "url"])).toMatchObject({ code: 0, stdout: `${f.endpoint}/\n` });
      await withOldRecord("controller", mode);
    }
    await f.stop();
    await withOldRecord("offline", "open");
  }, 120_000);
});
