"use strict";
/** GET /api/tokens?network=devnet
 *  Global listing: every pool account owned by the RoyaltyMint market
 *  program, enriched with mint metadata (name/symbol/fee/supply) read
 *  in one batched getMultipleAccounts call. Price/liquidity/mcap are
 *  computed from the on-chain curve reserves — nothing invented.
 *  Mainnet: market program not deployed there yet -> empty + note. */
const {
  withApi, getNetwork, fetchGlobalPools, rpcMultipleAccounts, accountData,
  parseMintAccount, explorerAddress, MARKET_PROGRAM_ID,
} = require("../_lib");

module.exports = withApi({ methods: ["GET"] }, async (req) => {
  const network = getNetwork(req);
  if (!network.marketDeployed) {
    return {
      network: network.key,
      marketProgram: MARKET_PROGRAM_ID,
      source: null,
      count: 0,
      tokens: [],
      note: "RoyaltyMint market program is not deployed on mainnet yet (devnet first, mainnet after Colosseum). No global mainnet listing exists to read.",
    };
  }
  const { pools, source } = await fetchGlobalPools(network);
  const mintInfos = pools.length
    ? await rpcMultipleAccounts(network, pools.map((p) => p.mint))
    : [];
  const tokens = pools.map((pool, i) => {
    const info = mintInfos[i];
    const mint = info ? parseMintAccount(accountData(info), info.owner) : null;
    const supply = mint ? mint.supply : null;
    return {
      mint: pool.mint,
      creator: pool.creator,
      name: mint ? mint.name : null,
      symbol: mint ? mint.symbol : null,
      uri: mint ? mint.uri : null,
      description: mint ? mint.description : null,
      decimals: mint ? mint.decimals : pool.decimals,
      supply,
      feeBps: mint && mint.feeConfig ? mint.feeConfig.feeBps : null,
      feePct: mint && mint.feeConfig ? mint.feeConfig.feePct : null,
      priceSol: pool.priceSol,
      liquiditySol: pool.liquiditySol,
      marketCapSol: pool.priceSol != null && supply != null ? pool.priceSol * supply : null,
      pool: {
        address: pool.pool,
        vault: pool.vault,
        solReserve: pool.solReserve,
        tokenReserve: pool.tokenReserve,
        virtualSol: pool.virtualSol,
      },
      explorer: explorerAddress(network, pool.mint),
    };
  });
  return { network: network.key, marketProgram: MARKET_PROGRAM_ID, source, count: tokens.length, tokens };
});
