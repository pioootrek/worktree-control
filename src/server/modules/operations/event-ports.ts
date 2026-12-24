import type { EventKind } from "@/shared/contracts/event-operations";
import type { StoredPrincipal } from "./requirements";
import type { ResourceResolver } from "./resolver";

/**
 * What one subscription has to tell, before any authorization. It names every
 * change on the installation, so only `events.subscribe` reads it, inside the
 * admitted phase that releases a frame.
 */
export type EventSourceItem =
  | { readonly type: "ready"; readonly epoch: string }
  /**
   * Changes since the last item, each with its own kinds, so a hidden change
   * never colours a visible one. `projects`: a project itself, or a
   * registration of it that no longer resolves (a detach). `kinds`: changes
   * of the whole controller.
   */
  | {
    readonly type: "changed";
    readonly registrations: ReadonlyMap<string, ReadonlySet<EventKind>>;
    readonly projects: ReadonlyMap<string, ReadonlySet<EventKind>>;
    readonly kinds: ReadonlySet<EventKind>;
  }
  | { readonly type: "knowledge-changed"; readonly projectIds: readonly string[] }
  | { readonly type: "heartbeat" };

/** The controller's subscription source (bootstrap's event hub). */
export interface EventSource {
  /**
   * One subscription, holding a slot of the stream budget until it ends:
   * `return()`, its lifetime or the source's own end. `busy`: the budget, in
   * total or of `principal`, is used up. `closed`: the controller stops.
   * Synchronous, and it never uses the caller's admission.
   */
  subscribe(principal: StoredPrincipal): AsyncIterableIterator<EventSourceItem> | "busy" | "closed";
}

export interface EventPorts {
  source: EventSource;
  resolver: Pick<ResourceResolver, "resolve">;
}
