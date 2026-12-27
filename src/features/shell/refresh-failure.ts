import type { RefreshFailure } from "@/features/dashboard/use-dashboard";
import type { TranslationKey } from "@/i18n/messages";

export const REFRESH_FAILURE_TEXT: Record<RefreshFailure, TranslationKey> = {
  refused: "dashboard.refresh.refused",
  unavailable: "dashboard.refresh.unavailable",
  untrusted: "dashboard.refresh.untrusted",
  notLoaded: "dashboard.refresh.notLoaded",
  stale: "dashboard.refresh.stale",
  dataUnavailable: "dashboard.refresh.dataUnavailable",
  connectionLost: "dashboard.connectionLost",
};
