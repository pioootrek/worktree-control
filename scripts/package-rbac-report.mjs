import { AssertionError } from "node:assert";

const npmCodes = new Set(["E404", "E401", "E403", "EACCES", "ECONNRESET", "EINTEGRITY", "ENOSPC", "ERESOLVE", "ETIMEDOUT"]);

export function failureReport(baseline, steps, error) {
  // Nested steps record their outcome before control returns to the enclosing step.
  const failureStep = steps.find(step => !step.ok)?.name;
  const report = { result: "failed", baseline, failureStep, steps, error: acceptanceError(error) };
  if (typeof error?.stderr === "string") {
    const code = /^npm error code (\S+)\r?$/m.exec(error.stderr)?.[1];
    if (npmCodes.has(code)) report.npmErrorCode = code;
  }
  return report;
}

// Error messages can contain command arguments, provider responses or assertion diffs.
export function acceptanceError(error) {
  if (error instanceof Error && ("cmd" in error || "stderr" in error || "stdout" in error)) {
    return "Subprocess failed";
  }
  if (error instanceof AssertionError) return "AssertionError: acceptance check failed";
  if (error instanceof SyntaxError) return "SyntaxError: invalid input";
  if (error instanceof TypeError) return "TypeError: acceptance step failed";
  if (error instanceof Error && error.message === "Finite fixture condition timed out.") {
    return "Finite fixture condition timed out.";
  }
  if (error instanceof Error && FIXTURE_MESSAGES.has(error.message)) return `Acceptance step failed: ${error.message}`;
  // Only the class name and a system, Node or SQLite code, each matched against a closed pattern: never a message or value.
  if (error instanceof Error) {
    const name = typeof error.name === "string" && /^[A-Z][A-Za-z]{0,40}Error$/.test(error.name) ? error.name : null;
    const code = typeof error.code === "string" && /^(?:E[A-Z]{2,20}|ERR_[A-Z_]{1,60}|SQLITE_[A-Z_]{1,40})$/.test(error.code) ? error.code : null;
    if (name || code) return `Acceptance step failed (${[name, code].filter(Boolean).join(" ")})`;
  }
  return "Acceptance step failed";
}
/** The fixture's own constant failure messages (deadlines and response bounds of package-rbac.mjs); they hold no value. */
const FIXTURE_MESSAGES = new Set(["Operations socket deadline", "Worker operations deadline", "Fixture request deadline", "Fixture response bound", "Fixture JSON response"]);
