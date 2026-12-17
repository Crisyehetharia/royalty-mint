"use strict";
/**
 * Wallet sign-in (Sign-In-With-Solana style), zero dependencies.
 *
 * Flow: POST /api/auth/nonce {wallet} -> {nonce, message, expiresAt}
 *       wallet signs `message` (ed25519, e.g. Phantom signMessage)
 *       POST /api/auth/verify {wallet, nonce, signature} -> session token
 *
 * Nonces: only the SHA-256 hash is kept, in-memory, TTL 5 minutes,
 * single-use (deleted on first verify attempt = replay protection).
 * CAVEAT: in-memory means per serverless instance. On Vercel the nonce
 * and verify calls can land on different instances, so production MUST
 * move this store to Redis/Postgres (see docs/backend.md). Locally and
 * in a warm single instance it is exact.
 *
 * Session token: base64url(payload).base64url(HMAC-SHA256(payload)),
 * payload {sub: wallet, iat, exp}. Secret from env AUTH_SECRET; if unset
 * a random per-instance secret is generated and labelled "ephemeral" in
 * the response — tokens then die on cold start / differ per instance.
 */
const crypto = require("crypto");
const { base58Decode, httpError } = require("../_lib");

const NONCE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_SEC = 24 * 60 * 60;

// Shared across handlers in the same process/instance via globalThis.
const nonceStore = globalThis.__rmNonceStore || (globalThis.__rmNonceStore = new Map());

const sha256Hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function sweepNonces(now) {
  for (const [k, v] of nonceStore) if (v.expiresAt <= now) nonceStore.delete(k);
}

function issueNonce(wallet) {
  const now = Date.now();
  sweepNonces(now);
  const nonce = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + NONCE_TTL_MS;
  const message = [
    "RoyaltyMint sign-in",
    "",
    "Sign this message to prove you own this wallet. It costs no SOL and sends no transaction.",
    "",
    `Wallet: ${wallet}`,
    `Nonce: ${nonce}`,
    `Issued: ${new Date(now).toISOString()}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
  ].join("\n");
  nonceStore.set(sha256Hex(nonce), { wallet, message, expiresAt });
  return { nonce, message, expiresAt: new Date(expiresAt).toISOString(), ttlSeconds: NONCE_TTL_MS / 1000 };
}

/** Consume a nonce exactly once. Returns the stored entry or throws. */
function consumeNonce(wallet, nonce) {
  if (typeof nonce !== "string" || !nonce)
    throw httpError(400, "missing_nonce", "nonce is required. Request one from POST /api/auth/nonce first.");
  const key = sha256Hex(nonce);
  const entry = nonceStore.get(key);
  // Delete before any further check: a nonce can never be tried twice,
  // even with a bad signature (brute-force / replay protection).
  nonceStore.delete(key);
  if (!entry)
    throw httpError(401, "invalid_nonce", "Nonce not found, expired, or already used. Request a fresh nonce and sign again.");
  if (entry.expiresAt <= Date.now())
    throw httpError(401, "expired_nonce", "Nonce expired (5 minute TTL). Request a fresh nonce and sign again.");
  if (entry.wallet !== wallet)
    throw httpError(401, "nonce_wallet_mismatch", "This nonce was issued for a different wallet.");
  return entry;
}

/** Accept a 64-byte ed25519 signature as base58 or base64. */
function decodeSignature(value) {
  if (typeof value !== "string" || !value.trim())
    throw httpError(400, "missing_signature", "signature is required (base58 or base64, 64 bytes).");
  const s = value.trim();
  if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) {
    try {
      const raw = base58Decode(s);
      if (raw.length === 64) return raw;
    } catch { /* fall through to base64 */ }
  }
  const raw = Buffer.from(s, "base64");
  if (raw.length === 64) return raw;
  throw httpError(400, "invalid_signature", "signature must decode to exactly 64 bytes (base58 or base64).");
}

/** Real ed25519 verification via Node crypto (SPKI DER from raw pubkey). */
function verifyEd25519(pubkeyRaw32, message, signature64) {
  // SPKI prefix for Ed25519 (OID 1.3.101.112): 302a300506032b6570032100
  const spki = Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(pubkeyRaw32),
  ]);
  const key = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  return crypto.verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature64));
}

/* ---------------- session token (HMAC) ---------------- */
let ephemeralSecret = null;
function authSecret() {
  if (process.env.AUTH_SECRET)
    return { secret: process.env.AUTH_SECRET, source: "env:AUTH_SECRET" };
  if (!ephemeralSecret) ephemeralSecret = crypto.randomBytes(32).toString("hex");
  return { secret: ephemeralSecret, source: "ephemeral-per-instance" };
}
const b64url = (buf) => Buffer.from(buf).toString("base64url");
function issueSessionToken(wallet) {
  const { secret, source } = authSecret();
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: wallet, iat: now, exp: now + SESSION_TTL_SEC, iss: "royaltymint" };
  const payloadB64 = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest();
  return {
    token: `${payloadB64}.${b64url(sig)}`,
    tokenType: "Bearer",
    expiresAt: new Date(payload.exp * 1000).toISOString(),
    secretSource: source,
  };
}
/** Verify a session token (for future protected endpoints). */
function verifySessionToken(token) {
  const { secret } = authSecret();
  const [payloadB64, sigB64] = String(token || "").split(".");
  if (!payloadB64 || !sigB64) throw httpError(401, "invalid_token", "Malformed session token.");
  const expected = crypto.createHmac("sha256", secret).update(payloadB64).digest();
  const given = Buffer.from(sigB64, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected))
    throw httpError(401, "invalid_token", "Session token signature mismatch.");
  let payload;
  try { payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")); }
  catch { throw httpError(401, "invalid_token", "Malformed session token payload."); }
  if (!payload.exp || payload.exp * 1000 <= Date.now())
    throw httpError(401, "expired_token", "Session token expired. Sign in again.");
  return payload;
}

module.exports = {
  NONCE_TTL_MS, SESSION_TTL_SEC,
  issueNonce, consumeNonce, decodeSignature, verifyEd25519,
  issueSessionToken, verifySessionToken,
};
