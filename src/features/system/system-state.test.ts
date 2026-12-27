import { describe, expect, it } from "vitest";
import { mcpDiagnosticsFixture } from "../../../tests/ui/mcp-sessions-fixture";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import type { CapacityView } from "@/features/runtime/capacity-dialog";
import { mcpPlaces, systemState } from "./system-state";

type Body = NonNullable<McpDiagnosticsRead["body"]>;
const capacity = (view: Partial<CapacityView> = {}, failure: string | null = null) => ({ value: { enabled: true, limit: 4, used: 1, holders: [], ...view }, failure });
const mcp = (change: (body: Body) => void = () => {}, error: McpDiagnosticsRead["error"] = null): McpDiagnosticsRead => {
  const body = mcpDiagnosticsFixture();
  change(body);
  return { body, receivedAt: 1, loading: false, error };
};
const slots = (used: number) => mcp(body => { Object.assign(body.mcp!.coordination!, { slots: used, limit: 10 }); });
const keys = (...input: Parameters<typeof systemState>) => {
  const { tone, sentences } = systemState(...input);
  return [tone, ...sentences.map(({ key }) => key.replace("systemView.", ""))];
};

describe("system state", () => {
  it("is good only while the MCP server runs with room and server slots are free", () => {
    expect(keys(capacity(), mcp())).toEqual(["good", "mcpRunning", "serversFree"]);
    expect(keys(capacity({ enabled: false, used: 9 }), mcp(body => { body.status = "disabled"; }))).toEqual(["good", "mcpDisabled", "serversUnlimited"]);
  });
  it("puts the worst part first", () => {
    expect(keys(capacity({ used: 4 }), mcp())).toEqual(["attention", "serversFull", "mcpRunning"]);
    expect(keys(capacity({ used: 4 }), mcp(body => { body.server.phase = "stopped"; }))).toEqual(["problem", "mcpStopped", "serversFull"]);
    expect(keys(capacity(), slots(8))).toEqual(["good", "mcpRunning", "serversFree"]);
    expect(keys(capacity(), slots(9))).toEqual(["attention", "mcpNearlyFull", "serversFree"]);
    expect(keys(capacity(), slots(10))).toEqual(["problem", "mcpFull", "serversFree"]);
  });
  it("never calls a failed, missing or refused reading good", () => {
    expect(keys(capacity({}, "busy"), mcp())).toEqual(["unknown", "serversUnread", "mcpRunning"]);
    expect(keys({ value: null, failure: null }, mcp())).toEqual(["unknown", "serversUnread", "mcpRunning"]);
    expect(keys(capacity(), mcp(undefined, "failed"))).toEqual(["unknown", "mcpUnread", "serversFree"]);
    expect(keys(capacity(), mcp(body => { body.mcp!.coordination = null; }))).toEqual(["unknown", "mcpPlacesUnread", "serversFree"]);
    expect(keys(null, null)).toEqual(["unknown", "nothingReadable"]);
    expect(keys(capacity(), null)).toEqual(["good", "serversFree"]);
  });
  it("counts the places of the session budget, and none it could not read", () => {
    expect(mcpPlaces(mcp().body)).toEqual({ used: 14, limit: 64 });
    expect(mcpPlaces(mcp(body => { body.mcp!.coordination = null; }).body)).toBeNull();
    expect(mcpPlaces(mcp(body => { body.mcp = null; }).body)).toBeNull();
    expect(mcpPlaces(null)).toBeNull();
  });
    expect(mcpPlaces(mcp(body => { delete body.mcp!.coordination; }).body)).toEqual({ used: 5, limit: 128 });
    expect(mcpPlaces(mcp(body => { body.mcp!.coordination = null; }).body)).toBeNull();
  });
});
