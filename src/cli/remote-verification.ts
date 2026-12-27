import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { WORKER_CREDENTIAL_PATTERN } from "@/server/transports/remote-worker-http";
import { remoteIdentifier as identifier, remoteProjectId } from "@/shared/contracts/remote-verification";
import { remoteDependencySetupSchema, remotePreparationTimeoutSchema } from "@/server/modules/remote-verification";

const remoteName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const absolutePath = z.string().refine(isAbsolute, "Absolute path required");
const mapping = z.object({ projectId: remoteProjectId, localProjectId: identifier, sourceCachePath: absolutePath, sourceRemote: remoteName, presetIds: z.array(identifier).min(1).max(16),
  dependencySetup: remoteDependencySetupSchema.optional(), preparationTimeoutMs: remotePreparationTimeoutSchema.optional(),
}).strict();
const listener = z.object({
  host: z.string().min(1), port: z.number().int().min(1).max(65535),
  keyFile: absolutePath.optional(), certFile: absolutePath.optional(), allowLoopbackHttpFixture: z.boolean().default(false),
  /** In open mode the listener authenticates nobody: see `worker-listener-exposure.ts`. */
  acknowledgeOpenModeExposure: z.boolean().default(false),
}).strict().superRefine((input, context) => {
  if (!!input.keyFile !== !!input.certFile || !input.keyFile && !(input.allowLoopbackHttpFixture && ["127.0.0.1", "::1"].includes(input.host))) context.addIssue({ code: "custom", message: "TLS required except explicit loopback HTTP fixture" });
});
export const remoteVerificationConfigSchema = z.object({
  version: z.literal(1),
  listener: listener.optional(),
  worker: z.object({
    workerId: identifier, origin: z.string().url(),
    /** The installation token or an agent account's token; omitted for a broker in open mode. */
    tokenFile: absolutePath.optional(),
    /** Without a slash at the end or `..`: the recovery records compare this path by its text. */
    workspaceRoot: absolutePath.transform(path => resolve(path)), allowLoopbackHttpFixture: z.boolean().default(false), mappings: z.array(mapping).min(1).max(16),
  }).strict().optional(),
}).strict().refine(value => value.listener || value.worker, "A listener or outbound worker is required");
export type RemoteVerificationConfig = z.infer<typeof remoteVerificationConfigSchema>;

const CREDENTIAL_FILE_BYTES = 4096;

/** Reject shared or symlinked credential files rather than silently repairing permissions. Never names the path or the content. */
export function readRemoteWorkerToken(path: string): string {
  let descriptor: number;
  // Non-blocking: opening a FIFO must not wait for its writer.
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw new Error("Worker token file could not be opened as a regular file."); }
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.mode & 0o077 || typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error("Worker token must be in an owner-only regular file.");
    if (metadata.size > CREDENTIAL_FILE_BYTES) throw new Error("Invalid worker token file.");
    const token = readFileSync(descriptor, "utf8").trim();
    if (!WORKER_CREDENTIAL_PATTERN.test(token)) throw new Error("Invalid worker token file.");
    return token;
  } finally { closeSync(descriptor); }
}
export function loadRemoteVerificationConfig(path: string | undefined): RemoteVerificationConfig | null {
  if (!path) return null;
  try { return remoteVerificationConfigSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch { throw new Error("Invalid remote verification configuration."); }
}
