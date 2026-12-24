import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { DevVaultError, type DevVaultKeyProvider } from "./contracts";

/**
 * Object keys sorted by code unit, undefined members omitted, arrays in order.
 * The AAD of every stored vault is this text, so its bytes must never change.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export class DevVaultCipher {
  constructor(private readonly provider: DevVaultKeyProvider) {}
  /** The key read once, for the several seals and opens of one operation. */
  unlocked(): DevVaultCipher {
    const key = this.key();
    return new DevVaultCipher({ key: () => key });
  }
  sameKey(other: DevVaultCipher): boolean { return timingSafeEqual(this.key(), other.key()); }
  private key(): Buffer {
    try {
      const key = this.provider.key();
      if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error();
      return key;
    } catch { throw new DevVaultError("vault_unavailable"); }
  }
  seal(value: unknown, projectId: string, profileId: string, revision: number): string {
    try {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key(), nonce);
      cipher.setAAD(Buffer.from(canonicalJson(["wtc-dev-vault-v1", projectId, profileId, revision])));
      const data = Buffer.concat([cipher.update(canonicalJson(value), "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
    } catch { throw new DevVaultError("vault_unavailable"); }
  }
  open<T>(ciphertext: string, projectId: string, profileId: string, revision: number): T {
    try {
      const data = Buffer.from(ciphertext, "base64");
      if (data.length < 30 || data.toString("base64") !== ciphertext) throw new Error();
      const cipher = createDecipheriv("aes-256-gcm", this.key(), data.subarray(0, 12));
      cipher.setAAD(Buffer.from(canonicalJson(["wtc-dev-vault-v1", projectId, profileId, revision])));
      cipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8")) as T;
    } catch { throw new DevVaultError("vault_unavailable"); }
  }
}
