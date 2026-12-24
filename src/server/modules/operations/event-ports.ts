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
   * Registrations that changed since the last item, each with its own kinds,
   * so a hidden change never colours a visible one.
   */
  | { readonly type: "registrations-changed"; readonly registrations: ReadonlyMap<string, ReadonlySet<EventKind>> }
  /**
   * What no registration names. `projects`: a project itself, or a
   * registration of it that no longer resolves (a detach); its kind is
   * `topology`. `kinds`: changes of the whole controller. Apart from the named
   * registrations, whose kinds a client would otherwise read again for all.
   */
  | { readonly type: "changed"; readonly projects: ReadonlySet<string>; readonly kinds: ReadonlySet<EventKind> }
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
