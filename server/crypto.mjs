import fs from "node:fs";
import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const FORMAT = "aes256gcm:v1";

/**
 * Load this server's at-rest encryption key, creating it on first run.
 * The key lives next to the saved scenes (data/server.key) — back it up
 * together with data/rooms/, or the saved scenes cannot be decrypted.
 */
export function loadOrCreateKey(keyPath) {
  try {
    const hex = fs.readFileSync(keyPath, "utf8").trim();
    const key = Buffer.from(hex, "hex");
    if (key.length === 32) return key;
    console.error(`[crypto] ${keyPath} is invalid; generating a fresh key (old scenes will not decrypt)`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, `${key.toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  return key;
}

export function encryptJSON(value, key) {
  if (!key) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    __enc: FORMAT,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ciphertext.toString("base64"),
  };
}

/**
 * Inverse of encryptJSON. Legacy plaintext payloads (written before
 * encryption was enabled) pass through unchanged and are re-encrypted
 * on their next save. Returns null if decryption fails.
 */
export function decryptJSON(parsed, key) {
  if (!parsed || typeof parsed !== "object" || parsed.__enc !== FORMAT) return parsed;
  if (!key) return null;
  try {
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      key,
      Buffer.from(parsed.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.ct, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    return null;
  }
}
