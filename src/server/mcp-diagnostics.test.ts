import { afterEach, expect, it, vi } from "vitest";
import { McpDiagnostics } from "./mcp-diagnostics";

afterEach(() => vi.useRealTimers());

it("caches process samples for five seconds without a sampling timer", () => {
  vi.useFakeTimers();
  const d = new McpDiagnostics(), first = d.snapshot().controllerProcess;
  vi.advanceTimersByTime(4999);
  expect(d.snapshot().controllerProcess).toBe(first);
  vi.advanceTimersByTime(1);
  expect(d.snapshot().controllerProcess).not.toBe(first);
  expect(vi.getTimerCount()).toBe(0);
});

it("answers exactly what the listener measures", () => {
  const d = new McpDiagnostics();
  d.connection(1); d.connection(1); d.connection(-1);
  d.removedAddressRequested(); d.removedAddressRequested();
  const snapshot = d.snapshot();
  expect(snapshot).toMatchObject({ schemaVersion: 2, connections: 1, removedAddressRequests: 2 });
  expect(Object.keys(snapshot).sort()).toEqual(["connections", "controllerProcess", "observedAt", "processSampleAgeMs", "processSampleIntervalMs", "removedAddressRequests", "schemaVersion"]);
});
