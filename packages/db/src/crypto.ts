import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * AES-256-GCM with a random nonce per value. The key lives in the environment, never in the database.
 * `context` (for example "bot-token") is authenticated, so a value cannot be moved to another column.
 *
 * To replace the key, put the new one first: ENCRYPTION_KEYS="new,old". Old values still open.
 */
export class Vault {
  readonly #keys: { id: string; key: Buffer }[];

  constructor(encodedKeys: string) {
    this.#keys = encodedKeys.split(",").map((raw) => {
      const key = Buffer.from(raw.trim(), "base64");
      if (key.length !== 32) throw new Error("ENCRYPTION_KEYS: every key must be 32 bytes in base64.");
      return { id: createHash("sha256").update(key).digest("hex").slice(0, 8), key };
    });
    if (this.#keys.length === 0) throw new Error("ENCRYPTION_KEYS is empty.");
  }

  encrypt(plain: string, context: string): string {
    const current = this.#keys[0];
    if (!current) throw new Error("No encryption key.");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", current.key, iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `v1.${current.id}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  }

  decrypt(value: string, context: string): string {
    const [version, keyId, data] = value.split(".");
    const entry = this.#keys.find((k) => k.id === keyId);
    if (version !== "v1" || !data) throw new Error("Unknown encrypted value format.");
    if (!entry) throw new Error("The key for this encrypted value is not configured.");
    const raw = Buffer.from(data, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", entry.key, raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }
}

export function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}
export function hmac(algorithm: "sha256" | "sha512", key: string, body: string): string {
  return createHmac(algorithm, key).update(body).digest("hex");
}
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
