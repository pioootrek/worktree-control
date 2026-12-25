/** Independent D3-9 catalogue expectations in operation ID order; they close the catalogue. */
export const EXPECTED_VAULT_IDS = ["vault.audit", "vault.import", "vault.list", "vault.read", "vault.recover_key", "vault.update"];
/** What an account lists: everything but the installation's key recovery. */
export const VAULT_ACCOUNT_TOOLS = ["vault_audit", "vault_import", "vault_list", "vault_read", "vault_update"];
/** What full authority lists. */
export const VAULT_TOOLS = ["vault_audit", "vault_import", "vault_list", "vault_read", "vault_recover_key", "vault_update"];
