"use strict";
/** GET /api/revenue/[wallet]?network=devnet
 *  Creator revenue view: tokens whose pool creator is this wallet, with
 *  the withheld transfer fee currently sitting on each mint (claimable
 *  by the withdraw authority via harvest + withdraw, signed in wallet).
 *  `withdrawn` is null: lifetime withdrawn totals are not stored on the
 *  mint, and without an indexer/DB we will not invent them. */
const {
  withApi, getNetwork, getParam, parsePubkey, fetchGlobalPools,
  rpcMultipleAccounts, accountData, parseMintAccount, explorerAddress,
} = require("../_lib");

module.exports = withApi({ methods: ["GET"] }, async (req) => {
  const network = getNetwork(req);
  const wallet = getParam(req, "wallet");
  parsePubkey(wallet, "wallet");

  if (!network.marketDeployed) {
    return {
      network: network.key, wallet, tokens: [], withdrawn: null,
      note: "Market program is not deployed on mainnet yet, so no creator pools or fee revenue exist there to read.",
    };
  }
  const { pools } = await fetchGlobalPools(network);
  const mine = pools.filter((p) => p.creator === wallet);
  const mintInfos = mine.length
    ? await rpcMultipleAccounts(network, mine.map((p) => p.mint)) : [];

  const tokens = mine.map((pool, i) => {
    const mint = mintInfos[i]
      ? parseMintAccount(accountData(mintInfos[i]), mintInfos[i].owner) : null;
    const fee = mint ? mint.feeConfig : null;
    const withdrawAuthority = fee ? fee.withdrawWithheldAuthority : null;
    const canClaim = withdrawAuthority === wallet;
    return {
      mint: pool.mint,
      name: mint ? mint.name : null,
      symbol: mint ? mint.symbol : null,
      decimals: mint ? mint.decimals : pool.decimals,
      feeBps: fee ? fee.feeBps : null,
      feePct: fee ? fee.feePct : null,
      pool: pool.pool,
      priceSol: pool.priceSol,
      liquiditySol: pool.liquiditySol,
      withdrawAuthority,
      // Withheld fees harvested onto the mint account itself.
      mintWithheld: fee ? fee.withheldAmount : null,
      mintWithheldRaw: fee ? fee.withheldAmountRaw : null,
      // Only claimable by this wallet if it is the withdraw authority.
      claimable: fee ? (canClaim ? fee.withheldAmount : null) : null,
      claimableNote: !fee
        ? "No transfer-fee config readable on this mint."
        : canClaim
          ? "Harvest withheld fees from token accounts to the mint, then withdraw from the mint — both signed by this wallet in the frontend (Claim Fees). Amount shown is what is already on the mint; unharvested fees in holder accounts add more."
          : "Withdraw authority is a different wallet, so this wallet cannot claim these fees.",
      withdrawn: null,
      explorer: explorerAddress(network, pool.mint),
    };
  });

  return {
    network: network.key,
    wallet,
    creatorTokenCount: tokens.length,
    tokens,
    withdrawn: null,
    withdrawnNote: "Lifetime withdrawn totals are not recorded on-chain on the mint; they require the indexer/DB (prisma/schema.prisma, not live yet). Reported as null instead of invented.",
  };
});
