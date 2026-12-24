import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";

/**
 * The address of a registration's server as this browser reaches it, or null while its protocol is unknown. A fresh
 * origin: the dashboard's own query may hold a pairing code and is never passed on.
 */
export function serverAddress({ configuration, project }: Pick<ConfiguredSnapshot, "configuration" | "project">, dashboardOrigin: string): string | null {
  if (!configuration) return null;
  const url = new URL(new URL(dashboardOrigin).origin);
  url.protocol = configuration.tlsMode !== "off" ? "https:" : "http:";
  url.port = String(project.port);
  return url.href;
}
