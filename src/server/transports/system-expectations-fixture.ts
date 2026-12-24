/** Independent D3-8a catalogue expectations in operation ID order. */
export const EXPECTED_SYSTEM_IDS = [
  "capacity.detail_read", "capacity.read", "capacity.set",
  "diagnostics.mcp", "directory.browse",
  "godot_web.configure", "godot_web.rebuild", "godot_web.status",
  "runtime_logs.read",
  "storage.cache_delete", "storage.read", "storage.refresh",
];
const tools = (family: string) => EXPECTED_SYSTEM_IDS.filter(id => id.startsWith(`${family}.`)).map(id => id.replace(".", "_"));
export const CAPACITY_TOOLS = tools("capacity");
/** The three families between `config.` and `knowledge.`. */
export const DIAGNOSTIC_TOOLS = [...tools("diagnostics"), ...tools("directory"), ...tools("godot_web")];
/** After the `runtime.` tools: the catalogue follows operation IDs, in which `runtime.` sorts before `runtime_logs.`. */
export const RUNTIME_LOGS_TOOLS = tools("runtime_logs");
export const STORAGE_TOOLS = tools("storage");
export const SYSTEM_TOOLS = [...CAPACITY_TOOLS, ...DIAGNOSTIC_TOOLS, ...RUNTIME_LOGS_TOOLS, ...STORAGE_TOOLS];
