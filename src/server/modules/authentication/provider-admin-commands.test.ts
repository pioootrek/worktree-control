import { describe, expect, it } from "vitest";
import { SecurityFenceBackupError, SecurityFenceError, type SecurityFenceCode } from "@/server/infrastructure/sqlite/security-fence";
import { MAINTENANCE_BACKUP_CATEGORIES } from "@/server/maintenance-backup-failure";
import { ProviderAdminError, providerAdminErrorBody, type ProviderAdminErrorCode } from "./provider-admin-commands";

const SECRET = "/fixture/secret";
const plain = (code: SecurityFenceCode) => ({ code, error: expect.any(String) });
/** A fence refusal with own values its type does not allow. */
const forged = (code: SecurityFenceCode, values: Record<string, unknown>) => Object.assign(new SecurityFenceError(code), values);

describe("the offline body of a failed fence maintenance", () => {
  it("names the category of a failed pre-establishment backup, and not its cause", () => {
    for (const category of MAINTENANCE_BACKUP_CATEGORIES) {
      const error = new SecurityFenceBackupError(category, Object.assign(new Error(SECRET), { code: "EIO" }));
      expect(providerAdminErrorBody(error)).toEqual({ ...plain("security_fence_backup_failed"), backupCategory: category });
      expect(`${JSON.stringify(error)}${JSON.stringify(providerAdminErrorBody(error))}`).not.toContain(SECRET);
    }
    expect(providerAdminErrorBody(new SecurityFenceBackupError())).toEqual(plain("security_fence_backup_failed"));
  });

  it("shows no value outside the closed lists, runs no accessor and reads nothing inherited", () => {
    const accessor = (code: SecurityFenceCode, key: string) => Object.defineProperty(new SecurityFenceError(code), key, { configurable: true, get() { throw new Error(SECRET); } });
    for (const value of [SECRET, "", "constructor", "Destination", ["io"], { toString: () => "io" }, 1, true, null]) {
      expect(providerAdminErrorBody(forged("security_fence_backup_failed", { backupCategory: value }))).toEqual(plain("security_fence_backup_failed"));
      expect(providerAdminErrorBody(forged("security_fence_pending", { maintenanceCategory: value }))).toEqual(plain("security_fence_pending"));
    }
    expect(providerAdminErrorBody(accessor("security_fence_backup_failed", "backupCategory"))).toEqual(plain("security_fence_backup_failed"));
    expect(providerAdminErrorBody(accessor("security_fence_recovery_required", "maintenanceCategory"))).toEqual(plain("security_fence_recovery_required"));
    const inherited = new SecurityFenceError("security_fence_pending");
    Reflect.deleteProperty(inherited, "maintenanceCategory");
    Object.setPrototypeOf(inherited, Object.create(SecurityFenceError.prototype, { maintenanceCategory: { value: "io" } }));
    expect(providerAdminErrorBody(inherited)).toEqual(plain("security_fence_pending"));
  });

  it("adds each category only to the refusals it belongs to", () => {
    const both = { backupCategory: "io", maintenanceCategory: "publication" };
    for (const code of ["security_fence_pending", "security_fence_recovery_required"] as const) expect(providerAdminErrorBody(forged(code, both))).toEqual({ ...plain(code), maintenanceCategory: "publication" });
    expect(providerAdminErrorBody(forged("security_fence_backup_failed", both))).toEqual({ ...plain("security_fence_backup_failed"), backupCategory: "io" });
    for (const code of ["security_fence_owner_running", "security_fence_establishment_required", "security_fence_preflight_changed", "security_fence_rehearsal_failed", "security_fence_operator_collision"] as const) {
      expect(providerAdminErrorBody(forged(code, both))).toEqual(plain(code));
    }
    expect(providerAdminErrorBody(Object.assign(new Error(SECRET), both))).toEqual({ code: "provider_failed", error: expect.any(String) });
  });

  it("checks a direct ProviderAdminError the same way", () => {
    const direct = (code: ProviderAdminErrorCode, values: Record<string, unknown>) => Object.assign(new ProviderAdminError(code), values);
    const body = (code: ProviderAdminErrorCode) => ({ code, error: expect.any(String) });
    const both = { backupCategory: "io", maintenanceCategory: "publication" };
    expect(providerAdminErrorBody(direct("security_fence_backup_failed", both))).toEqual({ ...body("security_fence_backup_failed"), backupCategory: "io" });
    for (const code of ["security_fence_pending", "security_fence_recovery_required"] as const) expect(providerAdminErrorBody(direct(code, both))).toEqual({ ...body(code), maintenanceCategory: "publication" });
    expect(providerAdminErrorBody(direct("provider_failed", both))).toEqual(body("provider_failed"));
    expect(providerAdminErrorBody(direct("security_fence_backup_failed", { backupCategory: SECRET }))).toEqual(body("security_fence_backup_failed"));
    expect(providerAdminErrorBody(direct("security_fence_pending", { maintenanceCategory: SECRET }))).toEqual(body("security_fence_pending"));
    for (const [code, key] of [["security_fence_backup_failed", "backupCategory"], ["security_fence_pending", "maintenanceCategory"]] as const) {
      let reads = 0;
      const accessor = Object.defineProperty(new ProviderAdminError(code), key, { configurable: true, get() { reads++; return "io"; } });
      expect(providerAdminErrorBody(accessor)).toEqual(body(code));
      expect(reads).toBe(0);
      const inherited = new ProviderAdminError(code);
      Reflect.deleteProperty(inherited, key);
      Object.setPrototypeOf(inherited, Object.create(ProviderAdminError.prototype, { [key]: { value: "io" } }));
      expect(providerAdminErrorBody(inherited)).toEqual(body(code));
    }
  });
});
