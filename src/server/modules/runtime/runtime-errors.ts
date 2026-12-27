/** Fixed, transport-safe failure for scoped callers; never carries foreign names, owners or capacity holders. */
export class ScopedRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ScopedRuntimeError";
  }
}
