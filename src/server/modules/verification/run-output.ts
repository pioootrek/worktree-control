/** What the job owner keeps of a run's output: the newest lines, each cut to a length. */
export const RUN_OUTPUT_LINES = 200;
export const RUN_OUTPUT_LINE_LENGTH = 2_000;

/** Whether a retained tail has lost output or may have: it is full, or a line has the length the owner cuts at. */
export function runOutputMayBeCut(lines: readonly string[]): boolean {
  return lines.length >= RUN_OUTPUT_LINES || lines.some(line => line.length >= RUN_OUTPUT_LINE_LENGTH);
}
