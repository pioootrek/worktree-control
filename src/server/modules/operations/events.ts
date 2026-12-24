import {
  EVENTS_INVALID_INPUT, EVENTS_SUBSCRIBE, eventKinds, parseEventsSubscribe, type EventFrame, type EventKind, type EventsSubscribeInput,
} from "@/shared/contracts/event-operations";
import type { ProjectId } from "@/shared/contracts/operations";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { EventPorts, EventSourceItem } from "./event-ports";
import type { StreamOperation } from "./operation";
import type { ReleaseContext } from "./release";
import { anyProject, type ResourceRef } from "./requirements";
import { resolveAllowingMissing, type ResourceResolver } from "./resolver";

/** A released frame with every field any frame may carry, for the runner's allowlist. */
interface ReleasedFrame {
  type: EventFrame["type"];
  epoch?: string;
  kinds?: EventKind[];
  registrationIds?: string[];
  all?: boolean;
  projectIds?: string[];
}
export type EventsSubscribeOperation = StreamOperation<EventsSubscribeInput, EventSourceItem, ReleasedFrame>;

const readable = (release: ReleaseContext, projectId: string | null) => release.can("project:read", projectId as ProjectId | null);

/** The registrations among `ids` the caller may read now, by their current parent. One that no longer exists is nobody's. */
function visibleRegistrations(resolver: Pick<ResourceResolver, "resolve">, ids: readonly string[], release: ReleaseContext): string[] {
  const refs: Record<string, ResourceRef> = {};
  ids.forEach((id, index) => { refs[`r${index}`] = { kind: "registration", id }; });
  const resolved = resolveAllowingMissing(resolver as ResourceResolver, refs, new Set(Object.keys(refs)), { now: release.now });
  return ids.filter((_id, index) => {
    const registration = resolved[`r${index}`];
    return registration !== undefined && readable(release, registration.projectId);
  });
}

function changedFrame(ports: EventPorts, item: Extract<EventSourceItem, { type: "changed" }>, release: ReleaseContext): EventFrame | null {
  const registrationIds = visibleRegistrations(ports.resolver, [...item.registrations.keys()], release);
  const projects = [...item.projects].filter(([projectId]) => readable(release, projectId));
  const all = item.kinds.size > 0 || projects.length > 0;
  if (!all && registrationIds.length === 0) return null;
  const kinds = new Set<EventKind>(item.kinds);
  for (const [, changed] of projects) for (const kind of changed) kinds.add(kind);
  for (const id of registrationIds) for (const kind of item.registrations.get(id)!) kinds.add(kind);
  // In the contract's order, never in the order in which something changed.
  return { type: "changed", kinds: eventKinds.filter(kind => kinds.has(kind)), registrationIds: all ? [] : registrationIds, all };
}

/**
 * `events.subscribe` (D3-8b, OPEN-9): change notifications for a browser, API
 * listener only. The runner decides `any_project(project:read)` again for
 * every item, the heartbeat included, and the projection filters what the item
 * names by that same decision. An item without anything for this caller
 * releases no frame.
 */
export function createEventsSubscribe(ports: EventPorts): EventsSubscribeOperation {
  if (typeof ports?.source?.subscribe !== "function" || typeof ports.resolver?.resolve !== "function") throw new TypeError("Invalid event ports.");
  const operation: EventsSubscribeOperation = {
    id: EVENTS_SUBSCRIBE,
    kind: "stream",
    excludedListeners: Object.freeze(["mcp", "unix", "worker", "offline"] as const),
    requirement: Object.freeze({ require: anyProject("project:read") }),
    parse(raw) {
      try { return parseEventsSubscribe(raw); } catch { throw new OperationError("invalid_request", EVENTS_INVALID_INPUT); }
    },
    resources: () => ({}),
    open(_input, scope) {
      // A subscription is no activity of a coordination session, and would outlive the request that presented one.
      if (scope.authority.coordinationSession) throw new OperationError("unauthenticated", "invalid_coordination_presentation");
      const source = ports.source.subscribe(durablePrincipal(scope.authority));
      if (source === "busy") throw new OperationError("busy", "too_many_streams", { retry: "retry" });
      if (source === "closed") throw new OperationError("unavailable", "stream_closed", { retry: "retry" });
      return source;
    },
    publicKeys: Object.freeze(["type", "epoch", "kinds", "registrationIds", "all", "projectIds"]),
    projectEvent(item, release) {
      switch (item.type) {
        case "ready": return { type: "ready", epoch: item.epoch };
        case "heartbeat": return { type: "heartbeat" };
        case "changed": return changedFrame(ports, item, release);
        case "knowledge-changed": {
          const projectIds = item.projectIds.filter(id => release.can("knowledge:read", id as ProjectId));
          return projectIds.length > 0 ? { type: "knowledge-changed", projectIds } : null;
        }
      }
    },
  };
  return Object.freeze(operation);
}
