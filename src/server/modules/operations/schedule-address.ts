import type { ResourceRef } from "./requirements";

const PREFIXES = Object.freeze({ schedule: "schedule:", execution: "execution:", vacant: "vacant:" });
type AddressKind = keyof typeof PREFIXES;

const reference = (kind: AddressKind, id: string): ResourceRef => ({ kind: "schedule", id: PREFIXES[kind] + id });
export const scheduleRef = (scheduleId: string) => reference("schedule", scheduleId);
/** A run of a schedule and its file: the project and the owner are those of the run, whatever the schedule does later. */
export const scheduleExecutionRef = (executionId: string) => reference("execution", executionId);
/** The place of a schedule that does not exist yet, in the project that will hold it. */
export const vacantScheduleRef = (projectId: string) => reference("vacant", projectId);

export function parseScheduleAddress(value: string): { kind: AddressKind; id: string } | null {
  for (const kind of Object.keys(PREFIXES) as AddressKind[]) {
    if (value.startsWith(PREFIXES[kind]) && value.length > PREFIXES[kind].length) return { kind, id: value.slice(PREFIXES[kind].length) };
  }
  return null;
}
