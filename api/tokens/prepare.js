"use strict";
/** POST /api/tokens/prepare {wallet,name,symbol,supply,decimals,feeBps,uri?,description?,network?}
 *  Validates a token configuration and returns a summary + rent estimate.
 *  It deliberately does NOT build or sign a transaction: the frontend
 *  builds the Token-2022 create transaction and the user's wallet signs.
 *  Limits mirror the create form in index.html (name<=32, symbol<=8,
 *  decimals 0..9, fee slider 0..5% = 0..500 bps). */
const {
  withApi, getNetwork, parsePubkey, httpError, rpc, LAMPORTS_PER_SOL,
} = require("../_lib");

// Token-2022 account sizing, mirroring js/app.js create flow:
// mintLen = getMintLen([TransferFeeConfig, MetadataPointer])
//         = 165 (padded base) + 1 (account type) + (4+108) + (4+64) = 346
// metadata extension appended by InitializeMetadata:
//         = 4 (TLV header) + pack({updateAuthority,mint,name,symbol,uri,additional})
const MINT_BASE_LEN = 346;
function metadataPackLen(name, symbol, uri, description) {
  const str = (s) => 4 + Buffer.byteLength(s, "utf8");
  let len = 32 + 32 + str(name) + str(symbol) + str(uri) + 4; // + additionalMetadata count
  if (description) len += str("description") + str(description);
  return len;
}
// Rent-exempt fallback if RPC is unreachable. Calibrated against devnet
// getMinimumBalanceForRentExemption (Dec 2026): (bytes + 128) * 2575
// lamports. RPC value is preferred whenever reachable (rentSource field).
const rentFormulaLamports = (bytes) => (bytes + 128) * 2575;

module.exports = withApi(
  { methods: ["POST"], rate: { limit: 30, windowMs: 60_000, bucket: "prepare" } },
  async (req, res, { body }) => {
    const network = getNetwork(req, body);
    parsePubkey(body.wallet, "wallet");

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 32)
      throw httpError(400, "invalid_name", "name is required, 1-32 characters.");
    const symbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
    if (!/^[A-Z0-9]{2,8}$/.test(symbol))
      throw httpError(400, "invalid_symbol", "symbol must be 2-8 characters, letters/digits only.");
    const supply = Number(body.supply);
    if (!Number.isSafeInteger(supply) || supply < 1 || supply > 1_000_000_000_000)
      throw httpError(400, "invalid_supply", "supply must be a whole number between 1 and 1,000,000,000,000.");
    const decimals = body.decimals === undefined ? 6 : Number(body.decimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9)
      throw httpError(400, "invalid_decimals", "decimals must be a whole number between 0 and 9 (most creator tokens use 6).");
    const feeBps = body.feeBps === undefined ? 100 : Number(body.feeBps);
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 500)
      throw httpError(400, "invalid_fee_bps", "feeBps must be a whole number between 0 and 500 (0-5%, matching the create form).");
    const uri = typeof body.uri === "string" ? body.uri.trim() : "";
    if (uri && !/^https:\/\//.test(uri))
      throw httpError(400, "invalid_uri", "uri must start with https:// when provided.");
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (description.length > 500)
      throw httpError(400, "invalid_description", "description must be at most 500 characters.");

    const supplyRaw = BigInt(supply) * 10n ** BigInt(decimals);
    if (supplyRaw >= 2n ** 64n)
      throw httpError(400, "invalid_supply", "supply * 10^decimals overflows u64. Reduce supply or decimals.");
    // Frontend cap: max fee per transfer = 1% of supply.
    const maximumFeeRaw = (BigInt(Math.max(1, Math.round(supply * 0.01)))) * 10n ** BigInt(decimals);

    const metadataLen = 4 + metadataPackLen(name, symbol, uri, description);
    const mintAccountBytes = MINT_BASE_LEN;
    const totalRentBytes = mintAccountBytes + metadataLen;
    // ATA rent: 165-byte base token account (extensions may add a little).
    const ataBytes = 165;

    let rentSource = "formula";
    let mintRentLamports = rentFormulaLamports(totalRentBytes);
    let ataRentLamports = rentFormulaLamports(ataBytes);
    try {
      const [mintRent, ataRent] = await Promise.all([
        rpc(network, "getMinimumBalanceForRentExemption", [totalRentBytes]),
        rpc(network, "getMinimumBalanceForRentExemption", [ataBytes]),
      ]);
      if (typeof mintRent === "number" && typeof ataRent === "number") {
        mintRentLamports = mintRent;
        ataRentLamports = ataRent;
        rentSource = "rpc:getMinimumBalanceForRentExemption";
      }
    } catch { /* keep formula estimate, labelled below */ }

    const txFeeLamports = 5000; // base fee per signature; mint keypair + wallet = 2 sigs in one tx
    const totalLamports = mintRentLamports + ataRentLamports + txFeeLamports * 2;

    return {
      network: network.key,
      wallet: body.wallet.trim(),
      config: {
        name, symbol, uri: uri || null, description: description || null,
        supply, decimals, supplyRaw: supplyRaw.toString(),
        feeBps, feePct: feeBps / 100,
        maximumFeeRaw: maximumFeeRaw.toString(),
        maximumFee: Number(maximumFeeRaw) / 10 ** decimals,
        standard: "Token-2022 (TransferFeeConfig + MetadataPointer + TokenMetadata)",
        authorities: {
          mint: body.wallet.trim(),
          freeze: null,
          transferFeeConfig: body.wallet.trim(),
          withdrawWithheld: body.wallet.trim(),
          metadataUpdate: body.wallet.trim(),
        },
      },
      estimate: {
        mintAccountBytes,
        metadataExtensionBytes: metadataLen,
        rentBytesTotal: totalRentBytes,
        mintRentLamports,
        ataRentLamports,
        transactionFeeLamports: txFeeLamports * 2,
        totalLamports,
        totalSol: totalLamports / LAMPORTS_PER_SOL,
        rentSource,
        note: "Estimate only. The frontend builds the transaction and the wallet signs it; actual rent is quoted by RPC at signing time. Pool creation (publishing globally) costs extra rent + seed SOL.",
      },
      nextStep: "Build the create transaction in the frontend (js/app.js) and have the wallet sign it. This endpoint never signs or submits anything.",
    };
  }
);
