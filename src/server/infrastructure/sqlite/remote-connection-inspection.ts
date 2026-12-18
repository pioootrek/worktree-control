import { SecurityFence } from "./security-fence";
import { ExclusiveSqliteConnection } from "./exclusive-connection";
import { IdentityService, type CredentialAuthenticationRecord } from "@/server/modules/identity";
import { OwnedSqliteDatabase } from "./owned-database";
import { IdentityQueries } from "./identity-queries";
import { RemoteConnectionQueries } from "./remote-connection-queries";

/**
 * Inspection authenticates without updating last-used timestamps or running
 * migrations. No agent can ever authorize inspection, so the inspection-only
 * lookup hides every `agent_token` row before verification: an agent token,
 * whatever its verifier (plain SHA-256 as `account.token_issue` stores it, or
 * the synthetic token-mode one), is refused as `invalid_credential` exactly
 * like an unknown or wrong token, and never reaches the installation-authority
 * check whose different refusal would tell a valid token from a wrong one.
 * Other credential kinds are read as before.
 */
class InspectionIdentityQueries extends IdentityQueries {
  override getCredentialForAuthentication(id: string): CredentialAuthenticationRecord | null {
    const record = super.getCredentialForAuthentication(id);
    return record?.kind === "agent_token" ? null : record;
  }
  override recordCredentialUsed(): void {}
}
/**
 * The read-only remote recovery inspection: an ordinary opening, so the
 * admission check runs (fence first, then the version and the upgrade marker)
 * before anything reads a row; inspection-only ownership refuses an
 * unfinished restore instead of recovering it. Nothing is written.
 */
export function openRemoteRecoveryInspection(path: string) {
  const owner = new OwnedSqliteDatabase(path, false, undefined, { inspectOnly: true, ordinary: true });
  try {
    const core=new ExclusiveSqliteConnection(owner.database,{},SecurityFence.attach(owner.canonicalPath,owner.database,false)).core;
    return {
      identity: new IdentityService(new InspectionIdentityQueries(core)),
      connection: new RemoteConnectionQueries(core),
      close() { owner.close(); },
    };
  } catch (error) { owner.close(); throw error; }
}
