import { createCipheriv, createHmac, randomBytes } from "node:crypto";

/**
 * Mirror of apps/relay/src/crypto.ts. The web side only ever encrypts (at the
 * OAuth callback); the relay owns decryption. Keep the formats in lockstep.
 */

function key(): Buffer {
  const raw = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY!, "base64");
  if (raw.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be exactly 32 bytes, base64-encoded");
  }
  return raw;
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/** Short-lived HS256 ticket the relay verifies on WebSocket upgrade. */
export function mintRelayTicket(profileId: string, ttlSeconds = 60): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({ sub: profileId, exp: Math.floor(Date.now() / 1000) + ttlSeconds }),
  ).toString("base64url");
  const signature = createHmac("sha256", process.env.RELAY_JWT_SECRET!)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}
