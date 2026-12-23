import { z } from "zod";

/** Common wire fields for configuration input and release. Browser-safe. */
export const registrationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
export const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/);
export const presetId = z.string().max(160).regex(/^(node|django|godot):[A-Za-z0-9._:-]+$/);
// Old assignments accepted arbitrary trimmed names. They can still be
// inspected and cleared, but a new assignment uses the adapter grammar.
export const storedPresetId = z.string().min(1).max(160).refine(id => id.trim() === id);
export const timeout = z.number().int().min(1).max(86_400_000);
export const tlsMode = z.enum(["off", "generated", "custom"]);
export const tlsPath = z.string().max(4096).refine(path => path.startsWith("/") && !/[\u0000-\u001f\u007f-\u009f]/.test(path)).nullable();

export function pathsMatchMode(tls: {
  mode: z.output<typeof tlsMode>; keyPath: string | null; certPath: string | null; caPath: string | null;
}): boolean {
  return tls.mode === "custom" ? tls.keyPath !== null && tls.certPath !== null
    : tls.keyPath === null && tls.certPath === null && tls.caPath === null;
}

export const testMode = z.enum(["clean", "inherit-server-profile"]);
export const nodeEnv = z.enum(["development", "production", "test"]).nullable();

// A requirement may refer to a controller-supplied
// name (e.g. PATH), while a user-defined variable may never override it.
// Structure must also exclude keys that cannot round-trip through the record
// parser or the release serializer (__proto__, constructor and toJSON).
const reserved = new Set([
  "PORT", "NODE_ENV", "PATH", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME",
]);
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const storedVariable = identifier.refine(key => !reserved.has(key) && !key.startsWith("DYLD_"));
const variable = storedVariable.refine(key => key !== "__proto__" && key !== "constructor" && key !== "toJSON");
const unique = (names: string[]) => new Set(names).size === names.length;
// Older profiles may have used names that cannot be JSON record keys on
// the operations surface. A structure read must still allow their removal.
export const storedVariableNames = z.array(storedVariable).max(100).refine(unique);
export const variableNames = z.array(variable).max(100).refine(unique);
export const storedRequirements = z.array(identifier).refine(unique);
export const requiredVariables = storedRequirements.max(256);
const literal = z.string().max(8192).refine(value => !/[\0\n\r]/.test(value) && value.trim() === value);
export const valuesRead = z.record(variable, literal).refine(map => Object.keys(map).length <= 100);
/** Omission leaves a value alone. Null clears only its literal. */
export const valuesPatch = z.record(variable, literal.nullable()).refine(map => {
  const size = Object.keys(map).length;
  return size > 0 && size <= 100;
});

const illFormed = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const invalid = () => new Error("invalid_configuration_data");

/**
 * Take a bounded snapshot before validation. Only plain JSON data is accepted,
 * with own, enumerable data properties read once. No user-supplied getter,
 * iterator or toJSON runs. Allow a full map of 100 literals in either direction
 * and room for both profile lists in a configuration read.
 */
export function copyConfigurationData(raw: unknown, kind: "input" | "result" | "storedStructure"): unknown {
  let remaining = kind === "input" ? 512 : 100_000;
  let units = 1024 * 1024;
  // Leave space for the 16 Vault names (up to 160 units) and revisions
  // that the controller adds to the stored structure at release.
  if (kind === "storedStructure") {
    remaining -= 16 * 3;
    units -= 16 * (160 + "name".length + "revision".length);
  }
  function text(value: string) {
    units -= value.length;
    if (units < 0 || illFormed.test(value)) throw invalid();
    return value;
  }
  function property(object: object, key: string, depth: number): unknown {
    const field = Object.getOwnPropertyDescriptor(object, key);
    if (!field?.enumerable || !("value" in field)) throw invalid();
    return copy(field.value, depth + 1);
  }
  function copy(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 6) throw invalid();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return text(value);
    if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
    if (typeof value !== "object") throw invalid();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) throw invalid();
      const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > remaining) throw invalid();
      if (Reflect.ownKeys(value).length !== length + 1) throw invalid();
      const items: unknown[] = [];
      for (let i = 0; i < length; i++) items.push(property(value, String(i), depth));
      return items;
    }
    if (prototype !== Object.prototype && prototype !== null) throw invalid();
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining) throw invalid();
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (typeof key !== "string" || key === "__proto__" || key === "toJSON") throw invalid();
      result[text(key)] = property(value, key, depth);
    }
    return result;
  }
  return copy(raw, 0);
}
