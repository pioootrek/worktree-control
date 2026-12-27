const PATHS = ["--data-dir", "--state-dir"];

/**
 * The arguments of a command with its verb first: path options before the verb
 * move behind it. Without a verb they stay as they are, and the caller's
 * grammar refuses them. Nothing is checked here.
 */
export function verbFirst(args: readonly string[]): readonly string[] {
  let at = 0;
  while (PATHS.includes(args[at] ?? "")) at += 2;
  return at === 0 || at >= args.length ? args : [args[at]!, ...args.slice(0, at), ...args.slice(at + 1)];
}
