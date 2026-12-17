"use strict";
/** POST /api/auth/verify {wallet, nonce, signature}
 *  signature = ed25519 over the exact message from /api/auth/nonce,
 *  base58 or base64. Nonce is single-use. Returns an HMAC session token. */
const { withApi, parsePubkey, httpError } = require("../_lib");
const { consumeNonce, decodeSignature, verifyEd25519, issueSessionToken } = require("./_auth");

module.exports = withApi(
  { methods: ["POST"], rate: { limit: 20, windowMs: 60_000, bucket: "auth-verify" } },
  async (req, res, { body }) => {
    const wallet = typeof body.wallet === "string" ? body.wallet.trim() : body.wallet;
    const pubkeyRaw = parsePubkey(wallet, "wallet");
    const entry = consumeNonce(wallet, body.nonce); // burns the nonce either way
    const signature = decodeSignature(body.signature);
    let valid = false;
    try { valid = verifyEd25519(pubkeyRaw, entry.message, signature); }
    catch { valid = false; }
    if (!valid)
      throw httpError(401, "invalid_signature",
        "Signature does not verify for this wallet and message. Request a fresh nonce and sign the exact message returned.");
    const session = issueSessionToken(wallet);
    return {
      wallet,
      authenticated: true,
      token: session.token,
      tokenType: session.tokenType,
      expiresAt: session.expiresAt,
      secretSource: session.secretSource,
      ...(session.secretSource !== "env:AUTH_SECRET"
        ? { warning: "AUTH_SECRET is not set: this token was signed with a random per-instance secret and will not survive a cold start or verify on another instance. Set AUTH_SECRET in Vercel env for production." }
        : {}),
    };
  }
);
