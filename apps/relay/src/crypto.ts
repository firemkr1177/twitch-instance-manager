import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { env } from "./env.js";

const KEY = Buffer.from(env.tokenEncryptionKey, "base64");
if (KEY.length !== 32) {
  throw new Error("TOKEN_ENCRYPTION_KEY must be exactly 32 bytes, base64-encoded");
}

/**
 * AES-256-GCM. Layout: v1.<iv>.<authTag>.<ciphertext>, each part base64url.
 * The version prefix leaves room to rotate the scheme without a data migration.
 */
export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decrypt(payload: string): string {
  const [version, ivPart, tagPart, dataPart] = payload.split(".");
  if (version !== "v1" || !ivPart || !tagPart || !dataPart) {
    throw new Error("Malformed encrypted payload");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    KEY,
    Buffer.from(ivPart, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

// --- Relay tickets ---------------------------------------------------------
// The web app mints a short-lived HS256 token naming the profile; the relay
// verifies it on WebSocket upgrade. Keeps Supabase session cookies out of the
// relay entirely.

type TicketPayload = { sub: string; exp: number };

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function sign(data: string): string {
  return createHmac("sha256", env.relayJwtSecret).update(data).digest("base64url");
}

export function verifyRelayTicket(token: string): { profileId: string } | null {
  const [headerPart, payloadPart, signaturePart] = token.split(".");
  if (!headerPart || !payloadPart || !signaturePart) return null;

  const expected = sign(`${headerPart}.${payloadPart}`);
  const given = Buffer.from(signaturePart);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;

  let payload: TicketPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload.sub !== "string" || typeof payload.exp !== "number") return null;
  if (payload.exp * 1000 < Date.now()) return null;

  return { profileId: payload.sub };
}

/** Exported for tests / parity with the web-side minting helper. */
export function mintRelayTicket(profileId: string, ttlSeconds = 60): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      sub: profileId,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    }),
  );
  return `${header}.${payload}.${sign(`${header}.${payload}`)}`;
}
