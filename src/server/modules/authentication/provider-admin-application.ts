import type { DatabaseAdmission } from "../../database-admission";
import type { Principal } from "../identity";
import type { AuthenticationService } from "./authentication-service";
import { parseProviderAdminCommand, ProviderAdminError, providerAdminFailure, type ProviderConfigurationInput } from "./provider-admin-commands";

/** Private persisted material. Never serialize through a transport. */
export interface ProviderConfiguration {
  format: 1; providerId: "better-auth"; entry: string; baseURL: string; secret: string;
}
export interface ProviderConfigurationPort {
  read(): ProviderConfiguration | null;
  configure(input: ProviderConfigurationInput, hasProviderData: boolean): void;
}
export type ProviderMaintenanceState = "not_loaded" | "loading" | "ready" | "failed" | "disposing" | "disposal_unconfirmed";
export interface ProviderAdministrationRuntime {
  state(): ProviderMaintenanceState;
  factorResetSupport?(): "not_loaded" | "supported" | "unsupported";
  configurationRestartRequired(current: ProviderConfiguration | null): boolean;
}
/**
 * Per-principal reads only. Accounts are created, listed and disabled by the
 * shared account operations (account.create, list, get, disable) and project
 * roles by role.list, grant and revoke; provider administration has no
 * account, membership or role writer and no owner.
 */
export interface ProviderAdministrationIdentity {
  principal(id: string): (Principal & { enrollment: "absent" | "active" | "revoked" }) | null;
  hasProviderData(): boolean;
}

/**
 * Shared local-operator workflow: status and configuration only. Only short
 * synchronous phases hold core admission, and nothing here loads the provider:
 * account enrollment and recovery are account.enroll and account.recover (D3-1d).
 */
export class ProviderAdminApplication {
  constructor(private readonly deps: {
    admission: DatabaseAdmission; authentication: AuthenticationService;
    configuration: ProviderConfigurationPort; identity: ProviderAdministrationIdentity;
    runtime: ProviderAdministrationRuntime; maintenance(): boolean;
    actor: "local-cli" | "local-admin";
    productionAccountModeAvailable?(): boolean;
  }) {}

  async execute(body: unknown): Promise<unknown> {
    try {
      const request = parseProviderAdminCommand(body), d = this.deps;
      const phase = <T>(operation: () => T) => d.admission.run(() => {
        if (d.maintenance()) throw new ProviderAdminError("maintenance");
        return operation();
      });
      if (request.action === "status") return await phase(() => {
        let current: ProviderConfiguration | null = null, configuration: "missing" | "valid" | "invalid" = "missing";
        try { current = d.configuration.read(); if (current) configuration = "valid"; } catch { configuration = "invalid"; }
        const mode = d.authentication.status();
        const principal = request.principalId === undefined ? undefined : d.identity.principal(request.principalId);
        if (request.principalId !== undefined && !principal) throw new ProviderAdminError("principal_unavailable");
        return { configuration, activeMode: mode.activeMode, configuredMode: mode.configuredMode,
          modeRestartRequired: mode.restartRequired, maintenance: d.runtime.state(),
          configurationRestartRequired: d.runtime.configurationRestartRequired(current),
          recovery: { password: "protected-local", factors: "preserve-by-default", reset: d.runtime.factorResetSupport?.() ?? "not_loaded" },
          productionAccountModeAvailable: d.productionAccountModeAvailable?.() ?? false, ...(principal ? { principal } : {}) };
      });
      return await phase(() => {
        d.configuration.configure(request.input, d.identity.hasProviderData());
        return { configured: true, configurationRestartRequired: d.runtime.configurationRestartRequired(d.configuration.read()) };
      });
    } catch (error) { throw providerAdminFailure(error); }
  }
}
