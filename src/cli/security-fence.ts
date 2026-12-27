import { resolve } from "node:path";
import packageJson from "../../package.json";
import { AuthenticationProviderError, ProviderAdminError } from "../server/modules/authentication";
import type { AppPaths } from "../server/paths";
import { diskFullRefusal, installationFull, outOfSpace } from "./storage-space";
import { establishSecurityFenceWithBackup, maintainSecurityFence, type SecurityMaintenanceCommand } from "../server/bootstrap/security-maintenance";
import { OPERATOR_COLLISION_NEXT_STEP, OWNER_CONTINUITY_GUIDANCE, OWNER_CONTINUITY_NEXT_STEP, OWNER_CONTINUITY_OPENING_GUIDANCE, SecurityFenceError, SecurityFenceOwnerContinuityError,
  SecurityFenceOwnerContinuityOpeningError } from "../server/infrastructure/sqlite";

/**
 * What the operator runs after a fence command. A trusted fence (after a
 * successful establish or resume, or a no-op on a fence already trusted) is
 * not yet an ordinary start: the database still needs `upgrade inspect`, which
 * says "current" when nothing is left to do. An inspection whose witness needs
 * `automatic` recovery (an exact prepared candidate at the current schema with
 * nothing pending) needs an ordinary start, which confirms it; the quarantine
 * of `auth fence resume` stays the step of an explicit recovery only. An
 * inspection that names a principal holding the reserved operator ID needs a
 * reviewed migration of it first: establish, resume and the upgrade refuse it.
 * An inspection that names an owner continuity failure (from target 57, the
 * versioned owner reader refuses the database) needs a reviewed migration
 * too, after a collision: establish and resume refuse it.
 */
function nextStep(status: { trusted: boolean; establishmentAllowed: boolean; witness?: { recovery: string }; operatorCollision?: unknown; ownerContinuity?: unknown }): string {
  if (status.operatorCollision) return OPERATOR_COLLISION_NEXT_STEP;
  if (status.trusted) return "upgrade inspect";
  if (status.witness?.recovery === "automatic") return "start the controller";
  if (status.ownerContinuity) return OWNER_CONTINUITY_NEXT_STEP;
  return status.establishmentAllowed ? "auth fence establish" : "auth fence resume";
}
/**
 * The public refusal of establish and resume when the owner reader refuses
 * the database: the public code (`security_fence_recovery_required`) and
 * shape are unchanged, with the owner continuity guidance in place of the
 * generic "use auth fence inspect", which would lead back to the same
 * refusal. Likewise, when step 57's `owner continuity` or `owner session`
 * invariant refuses the opening of any fence command (inspect included), the public code stays
 * `security_fence_pending` with the opening's guidance. Every other error is
 * as it was.
 */
function fenceFailure(error: unknown): unknown {
  const guided = (code: "security_fence_recovery_required" | "security_fence_pending", guidance: string) => {
    const refusal = new ProviderAdminError(code);
    refusal.message = guidance;
    return refusal;
  };
  if (error instanceof SecurityFenceOwnerContinuityOpeningError) return guided("security_fence_pending", OWNER_CONTINUITY_OPENING_GUIDANCE);
  if (error instanceof SecurityFenceOwnerContinuityError) return guided("security_fence_recovery_required", OWNER_CONTINUITY_GUIDANCE);
  return error;
}

/**
 * An inspection that a full disk stopped names the disk. It changes nothing, so this holds wherever it stopped: before
 * the lock with the system's own error, or later, where `security_fence_pending` stands for any unexpected failure.
 * Every refusal with a finding of its own keeps it, whatever the disk.
 */
function inspectionFailure(error: unknown, paths: AppPaths): ProviderAdminError | null {
  if (error instanceof SecurityFenceOwnerContinuityOpeningError) return null;
  const unexplained = !(error instanceof AuthenticationProviderError || error instanceof ProviderAdminError)
    || (error instanceof SecurityFenceError && error.code === "security_fence_pending");
  return diskFullRefusal(error, outOfSpace(error) || (unexplained && installationFull(paths)));
}

/**
 * `auth fence inspect`, `auth fence establish --expect <hash> --backup-dir <dir>`
 * and `auth fence resume --expect <hash> --mode <mode>`. No secret arguments,
 * no online fallback and no caller-supplied trust flag. `--backup-dir` is
 * required by establish and refused elsewhere: one non-blank, NUL-free value,
 * made absolute. Establish takes its pre-establishment backup there
 * (`pre-establishment-v<source schema>-<UUID>`) before anything is written; a
 * trusted no-op takes none.
 */
export async function runSecurityFenceCommand(args: readonly string[], paths: AppPaths, write: (line:string)=>void, applicationVersion: string = packageJson.version): Promise<void> {
  const positional: string[] = [], flags = new Map<string,string>();
  for (let i=0;i<args.length;i++) {
    const item=args[i]!;
    if (!item.startsWith("-")) { positional.push(item); continue; }
    if (!["--expect","--mode","--backup-dir","--data-dir","--state-dir"].includes(item) || flags.has(item)) throw new ProviderAdminError("invalid_input");
    const value=args[++i];
    if (!value || value.startsWith("--")) throw new ProviderAdminError("invalid_input");
    flags.set(item,value);
  }
  if (positional.length!==2 || positional[0]!=="fence") throw new ProviderAdminError("invalid_input");
  const action=positional[1], expect=flags.get("--expect"), mode=flags.get("--mode"), directory=flags.get("--backup-dir");
  if (action==="establish") {
    if (!expect || !/^[0-9a-f]{64}$/.test(expect) || mode!==undefined || directory===undefined || !directory.trim() || directory.includes("\0")) throw new ProviderAdminError("invalid_input");
    let result: Awaited<ReturnType<typeof establishSecurityFenceWithBackup>>;
    try { result=await establishSecurityFenceWithBackup(paths,{action,expect},{directory:resolve(directory),applicationVersion}); } catch (error) { throw fenceFailure(error); }
    write(JSON.stringify({...result,nextStep:nextStep(result)},null,2));
    return;
  }
  let command: SecurityMaintenanceCommand;
  if (directory!==undefined) throw new ProviderAdminError("invalid_input");
  if (action==="inspect" && !expect && !mode) command={action};
  else if (action==="resume" && expect && /^[0-9a-f]{64}$/.test(expect) && (mode==="token"||mode==="open"||mode==="better-auth")) command={action,expect,mode};
  else throw new ProviderAdminError("invalid_input");
  let result: ReturnType<typeof maintainSecurityFence>;
  try { result=maintainSecurityFence(paths,command); } catch (error) { throw (command.action==="inspect" ? inspectionFailure(error,paths) : null) ?? fenceFailure(error); }
  write(JSON.stringify({...result,nextStep:nextStep(result)},null,2));
}
