import { randomUUID } from "node:crypto";
import { VAULT_ENVIRONMENT_BYTES, VAULT_MAX_VARIABLES } from "@/shared/contracts/vault-dotenv";
import { VAULT_MAX_ENTRIES } from "@/shared/contracts/vault-operations";
import { VAULT_AUDIT_MAX_EVENTS } from "@/shared/contracts/vault-results";
import { DevVaultError, type DevVaultKeyProvider, type DevVaultReplacement, type DevVaultStore } from "./contracts";
import { canonicalJson, DevVaultCipher } from "./crypto";

/** `id` and `revision` are part of the payload's AAD. An entry stored before D3-9 has no name and is known by its ID. */
interface Profile { id: string; name?: string; revision: number; payload: string; createdAt: string; updatedAt: string }
interface Audit { operation: string; actorId: string; at: string; profileId?: string }
interface VaultState { profiles: Profile[]; audit: Audit[] }
interface Opened { state: VaultState; version: number; cipher: DevVaultCipher }
type Values = Record<string, string>;

export interface VaultEntry { entryId: string; name: string; revision: number; createdAt: string; updatedAt: string }
export interface VaultReceipt { entryId: string; name: string; revision: number }
export interface VaultAuditEvent { at: string; operation: string; actorId: string; entryId: string | null }
/** `commit` is called once, after every check and seal and immediately before the store writes. */
export interface VaultWriter { actorId: string; commit(): void }

const refuse = (code: DevVaultError["code"]): never => { throw new DevVaultError(code); };
/** Lets only the Vault's own refusals pass: a store fault says nothing about a key. */
function keyRefusal(error: unknown): void { if (!(error instanceof DevVaultError)) throw error; }
const nameOf = (profile: Profile) => profile.name ?? profile.id;
const metadata = (profile: Profile): VaultEntry => ({
  entryId: profile.id, name: nameOf(profile), revision: profile.revision, createdAt: profile.createdAt, updatedAt: profile.updatedAt,
});
const receipt = ({ id, name, revision }: Profile & { name: string }): VaultReceipt => ({ entryId: id, name, revision });

/**
 * The encrypted DEV Vault of each registration. It decides nothing about
 * access: every method runs synchronously inside the admitted phase in which
 * the operations runner authorized the caller.
 *
 * A state written before D3-9 also holds access requests, grants and replay
 * receipts, some with values. They are never read, confer nothing, and are
 * gone after the next write of that vault.
 */
export class DevVaultService {
  private readonly cipher: DevVaultCipher;
  private readonly recovery: DevVaultCipher;
  constructor(
    private readonly store: DevVaultStore,
    keys: DevVaultKeyProvider,
    recoveryKeys: DevVaultKeyProvider = { key: () => refuse("vault_unavailable") },
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly id: () => string = randomUUID,
  ) {
    this.cipher = new DevVaultCipher(keys);
    this.recovery = new DevVaultCipher(recoveryKeys);
  }

  /**
   * For `config.read`: names and revisions, from the outer envelope alone. No key is needed without a vault, and
   * null means that no key opens it: the rest of the configuration stays readable.
   */
  configurationEntries(registrationId: string): { name: string; revision: number }[] | null {
    if (!this.store.load(registrationId)) return [];
    try { return this.open(registrationId).state.profiles.map(profile => ({ name: nameOf(profile), revision: profile.revision })); } catch (error) {
      keyRefusal(error);
      return null;
    }
  }

  list(registrationId: string): (VaultEntry & { variableNames: string[] })[] {
    const { state, cipher } = this.open(registrationId);
    return state.profiles.map(profile => ({ ...metadata(profile), variableNames: Object.keys(this.values(cipher, registrationId, profile)) }));
  }

  read(registrationId: string, entryId: string): VaultEntry & { values: Values } {
    const { state, cipher } = this.open(registrationId);
    const profile = this.profile(state, entryId);
    return { ...metadata(profile), values: this.values(cipher, registrationId, profile) };
  }

  /** Newest first. */
  audit(registrationId: string): VaultAuditEvent[] {
    return this.open(registrationId).state.audit.map(({ at, operation, actorId, profileId }) => ({ at, operation, actorId, entryId: profileId ?? null })).reverse();
  }

  import(registrationId: string, name: string, values: Values, writer: VaultWriter): VaultReceipt {
    const opened = this.open(registrationId), { profiles } = opened.state;
    if (profiles.some(profile => nameOf(profile) === name)) refuse("vault_name_taken");
    if (profiles.length >= VAULT_MAX_ENTRIES) refuse("vault_limit");
    const at = this.clock();
    const profile = { id: this.id(), name, revision: 1, payload: "", createdAt: at, updatedAt: at };
    profile.payload = this.seal(opened.cipher, registrationId, profile, values);
    profiles.push(profile);
    this.save(registrationId, opened, { operation: "vault.import", actorId: writer.actorId, at, profileId: profile.id }, writer);
    return receipt(profile);
  }

  /** A null removes its variable. The last one may go too: an entry cannot be deleted, but it can be emptied. */
  update(registrationId: string, entryId: string, expectedRevision: number, change: { name?: string; values?: Readonly<Record<string, string | null>> },
    writer: VaultWriter): VaultReceipt {
    const opened = this.open(registrationId), { profiles } = opened.state;
    const profile = this.profile(opened.state, entryId);
    if (profile.revision !== expectedRevision) refuse("vault_revision_conflict");
    const name = change.name ?? nameOf(profile);
    if (profiles.some(other => other !== profile && nameOf(other) === name)) refuse("vault_name_taken");
    const values = new Map(Object.entries(this.values(opened.cipher, registrationId, profile)));
    for (const [key, value] of Object.entries(change.values ?? {})) {
      if (value === null) values.delete(key); else values.set(key, value);
    }
    const at = this.clock();
    const next = { ...profile, name, revision: profile.revision + 1, updatedAt: at };
    next.payload = this.seal(opened.cipher, registrationId, next, Object.fromEntries(values));
    profiles[profiles.indexOf(profile)] = next;
    this.save(registrationId, opened, { operation: "vault.update", actorId: writer.actorId, at, profileId: entryId }, writer);
    return receipt(next);
  }

  /**
   * Encrypts every vault that only the recovery key opens again under the
   * current key. Entries keep their IDs, names, revisions and values; the state
   * moves one version and records the event.
   *
   * All of them are written in one transaction, so an interruption leaves every
   * vault under the key it had, and repeating the operation is safe. A vault
   * neither key opens is counted and left untouched. No value leaves here.
   */
  recoverKey(writer: VaultWriter): { recovered: number; current: number; unreadable: number } {
    const next = this.cipher.unlocked();
    let previous: DevVaultCipher;
    try { previous = this.recovery.unlocked(); } catch { return refuse("vault_recovery_key_unavailable"); }
    if (next.sameKey(previous)) refuse("vault_recovery_key_unchanged");
    const at = this.clock(), replacements: DevVaultReplacement[] = [];
    let current = 0, unreadable = 0;
    for (const registrationId of this.store.registrations()) {
      if (this.opens(registrationId, next)) { current++; continue; }
      try {
        const opened = this.open(registrationId, previous);
        const profiles = opened.state.profiles.map(profile => ({
          ...profile, payload: next.seal(this.values(previous, registrationId, profile), registrationId, profile.id, profile.revision),
        }));
        replacements.push({ projectId: registrationId, expectedVersion: opened.version, ciphertext: this.sealState(registrationId, { ...opened, cipher: next,
          state: { ...opened.state, profiles } }, { operation: "vault.recover_key", actorId: writer.actorId, at }) });
      } catch (error) { keyRefusal(error); unreadable++; }
    }
    writer.commit();
    if (replacements.length > 0 && !this.store.replace(replacements)) refuse("vault_conflict");
    return { recovered: replacements.length, current, unreadable };
  }

  private opens(registrationId: string, cipher: DevVaultCipher): boolean {
    try { this.open(registrationId, cipher); return true; } catch (error) { keyRefusal(error); return false; }
  }

  private open(registrationId: string, cipher = this.cipher.unlocked()): Opened {
    const snapshot = this.store.load(registrationId);
    if (!snapshot) return { state: { profiles: [], audit: [] }, version: 0, cipher };
    let stored: VaultState;
    try { stored = cipher.open<VaultState>(snapshot.ciphertext, registrationId, "state", snapshot.version); } catch { return refuse("vault_unreadable"); }
    // Only these two: whatever else an older state holds is dropped here.
    return { state: { profiles: stored.profiles, audit: stored.audit }, version: snapshot.version, cipher };
  }

  private profile(state: VaultState, entryId: string): Profile {
    return state.profiles.find(profile => profile.id === entryId) ?? refuse("vault_entry_not_found");
  }

  private values(cipher: DevVaultCipher, registrationId: string, profile: Profile): Values {
    try { return cipher.open<Values>(profile.payload, registrationId, profile.id, profile.revision); } catch { return refuse("vault_unreadable"); }
  }

  private seal(cipher: DevVaultCipher, registrationId: string, profile: Profile, values: Values): string {
    if (Object.keys(values).length > VAULT_MAX_VARIABLES || Buffer.byteLength(canonicalJson(values)) > VAULT_ENVIRONMENT_BYTES) refuse("vault_limit");
    return cipher.seal(values, registrationId, profile.id, profile.revision);
  }

  private sealState(registrationId: string, { state, version, cipher }: Opened, event: Audit): string {
    const audit = [...state.audit, event].slice(-VAULT_AUDIT_MAX_EVENTS);
    return cipher.seal({ profiles: state.profiles, audit }, registrationId, "state", version + 1);
  }

  private save(registrationId: string, opened: Opened, event: Audit, writer: VaultWriter): void {
    const ciphertext = this.sealState(registrationId, opened, event);
    writer.commit();
    if (!this.store.commit(registrationId, opened.version, ciphertext)) refuse("vault_conflict");
  }
}
