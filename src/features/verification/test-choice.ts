export interface TestChoice { worktreePath: string; presetId: string }

/** The last test queued per registration. It lives as long as the session that queued it and is never stored. */
const choices = new WeakMap<object, Map<string, TestChoice>>();

const isOwner = (owner: unknown): owner is object => typeof owner === "object" && owner !== null;

export const lastTestChoice = (owner: unknown, registrationId: string): TestChoice | null =>
  (isOwner(owner) ? choices.get(owner)?.get(registrationId) : undefined) ?? null;

export function rememberTestChoice(owner: unknown, registrationId: string, choice: TestChoice): void {
  if (!isOwner(owner)) return;
  const known = choices.get(owner) ?? new Map<string, TestChoice>();
  choices.set(owner, known.set(registrationId, choice));
}
