"use strict";
/** POST /api/auth/nonce {wallet} -> {nonce, message, expiresAt, ttlSeconds}
 *  The wallet signs `message` with signMessage; see _auth.js for caveats. */
const { withApi, parsePubkey } = require("../_lib");
const { issueNonce } = require("./_auth");

module.exports = withApi(
  { methods: ["POST"], rate: { limit: 20, windowMs: 60_000, bucket: "auth-nonce" } },
  async (req, res, { body }) => {
    parsePubkey(body.wallet, "wallet");
    const { nonce, message, expiresAt, ttlSeconds } = issueNonce(body.wallet.trim());
    return { wallet: body.wallet.trim(), nonce, message, expiresAt, ttlSeconds };
  }
);
