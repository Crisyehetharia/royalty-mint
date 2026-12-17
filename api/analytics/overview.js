"use strict";
/** GET /api/analytics/overview?network=devnet
 *  Totals from on-chain pool accounts + trade volume parsed from
 *  RM_TRADE program logs in the market program's recent transactions.
 *  Volume is a bounded sample (latest 50 program txs) and labelled as
 *  such; if log parsing fails, volume is null — never invented.
 *  Lifetime volume needs the indexer/DB (not live yet). */
const {
  withApi, getNetwork, fetchGlobalPools, rpc, mapLimit,
  MARKET_PROGRAM_ID, LAMPORTS_PER_SOL,
} = require("../_lib");

const SAMPLE_TX_LIMIT = 50;

async function sampledTradeVolume(network) {
  const sigs = await rpc(network, "getSignaturesForAddress", [
    MARKET_PROGRAM_ID, { limit: SAMPLE_TX_LIMIT, commitment: "confirmed" },
  ]);
  const ok = (sigs || []).filter((s) => !s.err);
  const txs = await mapLimit(ok, 4, (s) =>
    rpc(network, "getTransaction", [
      s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    ]).catch(() => null));
  let volumeLamports = 0n, tradeCount = 0, buys = 0, sells = 0;
  const perMint = new Map();
  for (const tx of txs) {
    for (const line of (tx && tx.meta && tx.meta.logMessages) || []) {
      const m = line.match(/RM_TRADE side=(buy|sell) mint=(\S+) sol=(\d+) tokens=(\d+) price_e6=(\d+)/);
      if (!m) continue;
      const sol = BigInt(m[3]);
      volumeLamports += sol;
      tradeCount++;
      if (m[1] === "buy") buys++; else sells++;
      const entry = perMint.get(m[2]) || { mint: m[2], trades: 0, volumeLamports: 0n };
      entry.trades++;
      entry.volumeLamports += sol;
      perMint.set(m[2], entry);
    }
  }
  return {
    sampledTransactions: ok.length,
    tradeCount, buys, sells,
    volumeSol: Number(volumeLamports) / LAMPORTS_PER_SOL,
    perMint: [...perMint.values()].map((e) => ({
      mint: e.mint, trades: e.trades,
      volumeSol: Number(e.volumeLamports) / LAMPORTS_PER_SOL,
    })),
  };
}

module.exports = withApi({ methods: ["GET"] }, async (req) => {
  const network = getNetwork(req);
  if (!network.marketDeployed) {
    return {
      network: network.key,
      marketProgram: MARKET_PROGRAM_ID,
      totalTokens: 0, totalPools: 0, totalLiquiditySol: 0,
      volume: null,
      note: "Market program is not deployed on mainnet yet; there is nothing on-chain to aggregate.",
    };
  }
  const { pools, source } = await fetchGlobalPools(network);
  const creators = new Set(pools.map((p) => p.creator));
  let volume = null, volumeNote = null;
  try {
    const sampled = await sampledTradeVolume(network);
    volume = { ...sampled, scope: `latest ${SAMPLE_TX_LIMIT} market-program transactions (sample, not lifetime)` };
  } catch (e) {
    volumeNote = "Trade-log volume could not be read from RPC right now; reported as null. Lifetime volume requires the indexer/DB.";
  }
  return {
    network: network.key,
    marketProgram: MARKET_PROGRAM_ID,
    source,
    totalTokens: pools.length, // one pool per mint = globally listed tokens
    totalPools: pools.length,
    totalCreators: creators.size,
    totalLiquiditySol: pools.reduce((s, p) => s + p.liquiditySol, 0),
    volume,
    ...(volumeNote ? { volumeNote } : {}),
  };
});
