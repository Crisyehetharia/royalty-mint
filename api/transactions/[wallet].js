"use strict";
/** GET /api/transactions/[wallet]?network=devnet&limit=20
 *  Most recent signatures touching the wallet (newest first). */
const {
  withApi, getNetwork, getParam, parsePubkey, rpc, explorerTx,
} = require("../_lib");

module.exports = withApi({ methods: ["GET"] }, async (req, res, { query }) => {
  const network = getNetwork(req);
  const wallet = getParam(req, "wallet");
  parsePubkey(wallet, "wallet");
  let limit = Number(query.limit || 20);
  if (!Number.isInteger(limit) || limit < 1) limit = 20;
  limit = Math.min(limit, 50);

  const sigs = await rpc(network, "getSignaturesForAddress", [
    wallet, { limit, commitment: "confirmed" },
  ]);
  const transactions = (sigs || []).map((s) => ({
    signature: s.signature,
    slot: s.slot,
    blockTime: s.blockTime || null,
    time: s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null,
    err: s.err || null,
    success: !s.err,
    confirmationStatus: s.confirmationStatus || null,
    memo: s.memo || null,
    explorer: explorerTx(network, s.signature),
  }));
  return { network: network.key, wallet, limit, count: transactions.length, transactions };
});
