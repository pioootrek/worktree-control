import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppPaths } from "../server/paths";
import type { ProjectMutationRequest } from "../shared/contracts/project-mutations";
import { runProjectsMutationCommand } from "./project-mutations";

/**
 * Registration discovery left the CLI with `project add` (D3-3b): the
 * operation canonicalizes the repository, selects its worktree, resolves the
 * launch and picks the port (`prepare-project-registration.test.ts` and the
 * operation's SQLite tests cover that). These cases pin the hand-off: the
 * command sends the caller's repository, made absolute and otherwise
 * unchanged, with no Git work, no symlink resolution and no port probe.
 */

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "wtc-cli-discovery-"));
  directories.push(path);
  return path;
}

async function submitted(args: string[], cwd: string): Promise<ProjectMutationRequest & { idempotencyKey?: string }> {
  const requests: Array<ProjectMutationRequest & { idempotencyKey?: string }> = [];
  const run = vi.fn(async (request: ProjectMutationRequest & { idempotencyKey?: string }, _paths: AppPaths) => { requests.push(request); });
  await runProjectsMutationCommand(args, { write: () => undefined, reportError: () => undefined }, { cwd, run });
  expect(run).toHaveBeenCalledTimes(1);
  return requests[0]!;
}

const repositoryOf = (request: ProjectMutationRequest) => {
  const input = request.input as { repositoryPath?: string; registration?: { repositoryPath: string } };
  return input.registration?.repositoryPath ?? input.repositoryPath;
};

describe("CLI repository hand-off", () => {
  it.each(["create", "attach"] as const)("%s sends a subdirectory, a symlink and a missing path as absolute spellings without Git", async verb => {
    const root = temporaryDirectory();
    mkdirSync(join(root, "repository", "src"), { recursive: true });
    symlinkSync(join(root, "repository"), join(root, "alias"), "dir");
    const cwd = join(root, "repository");
    const prefix = verb === "create" ? ["create", "--name", "App"] : ["attach", "project-1", "--name", "App"];
    const cases: Array<[string, string]> = [
      ["src", join(root, "repository", "src")],
      [join(root, "alias", "src"), join(root, "alias", "src")],
      [relative(cwd, join(root, "alias", "src")), join(root, "alias", "src")],
      [join(root, "missing"), join(root, "missing")],
      [".", cwd],
    ];
    for (const [given, sent] of cases) {
      const request = await submitted([...prefix, "--repository", given], cwd);
      expect(repositoryOf(request), given).toBe(sent);
      // No port is chosen here: an omitted port stays omitted for the operation to select.
      const input = request.input as { port?: number; registration?: { port?: number } };
      expect(input.registration?.port ?? input.port, given).toBeUndefined();
    }
  });

  it("keeps an explicit port and preset for the operation to check", async () => {
    const request = await submitted(["create", "--name", "App", "--repository", "/srv/app", "--port", "3210", "--preset", "none"], "/work");
    expect(request.input).toEqual({ name: "App", registration: { repositoryPath: "/srv/app", port: 3210, launchPreset: "none" } });
  });
});
