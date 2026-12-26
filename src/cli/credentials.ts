import { readProductEnvironment } from "../server/product-environment";

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Returns the first nonempty credential variable; each `WORKTREE_CONTROL_*` name falls back to its
 * deprecated `WORKTREE_SWITCHER_*` predecessor. Absence is not an error here: the controller's
 * active mode decides, so open mode proceeds anonymously and protected modes reject.
 */
export function cliCredential(environment: Environment, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = readProductEnvironment(environment, name)?.trim();
    if (value) return value;
  }
  return undefined;
}
