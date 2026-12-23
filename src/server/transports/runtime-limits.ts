import { runtimeMutationIds } from "@/shared/contracts/runtime-operations";

// A page of 100 registrations carrying 120 timestamped samples each can
// exceed the ordinary 256 KiB. Only this read takes the additional allowance.
export const RUNTIME_METRICS_RESPONSE_BYTES = 1024 * 1024;

// A launch can spend 45 seconds in readiness alone. Only lifecycle writes
// receive this extension, after their body has been read and classified.
export const RUNTIME_EFFECT_EXTENSION_MS = 60_000;
export const runtimeExtensionMs = (id: string) =>
  runtimeMutationIds.some(operation => operation === id) ? RUNTIME_EFFECT_EXTENSION_MS : 0;
