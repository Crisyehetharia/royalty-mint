"use strict";
/** GET /api/tokens/[mint]?network=devnet
 *  Detail for one mint: parsed Token-2022 mint (supply, decimals,
 *  authorities, transfer-fee config, metadata) + its market pool if one
 *  exists (price/liquidity/mcap from curve reserves). */
const {
  withApi, getNetwork, getParam, parsePubkey, httpError, rpcMultipleAccounts,
  accountData, parseMintAccount, parsePoolState, poolPdas, explorerAddress,
  TOKEN_2022_PROGRAM_ID,
} = require("../_lib");

module.exports = withApi({ methods: ["GET"] }, async (req) => {
  const network = getNetwork(req);
  const mint = getParam(req, "mint");
  parsePubkey(mint, "mint");
  const { pool: poolAddress, vault } = poolPdas(mint);
  const [mintInfo, poolInfo] = await rpcMultipleAccounts(network, [mint, poolAddress]);
  if (!mintInfo)
    throw httpError(404, "mint_not_found", `No account found for mint ${mint} on ${network.key}.`);
  const parsed = parseMintAccount(accountData(mintInfo), mintInfo.owner);
  if (!parsed)
    throw httpError(422, "not_a_mint", `Account ${mint} exists but is not a parseable mint account.`);
  const pool = poolInfo ? parsePoolState(accountData(poolInfo), poolAddress) : null;
  return {
    network: network.key,
    mint,
    owner: mintInfo.owner,
    isToken2022: mintInfo.owner === TOKEN_2022_PROGRAM_ID,
    lamports: mintInfo.lamports,
    name: parsed.name,
    symbol: parsed.symbol,
    uri: parsed.uri,
    description: parsed.description,
    decimals: parsed.decimals,
    supply: parsed.supply,
    supplyRaw: parsed.supplyRaw,
    authorities: {
      mint: parsed.mintAuthority,
      freeze: parsed.freezeAuthority,
      metadataUpdate: parsed.metadataUpdateAuthority,
      transferFeeConfig: parsed.feeConfig ? parsed.feeConfig.transferFeeConfigAuthority : null,
      withdrawWithheld: parsed.feeConfig ? parsed.feeConfig.withdrawWithheldAuthority : null,
    },
    feeConfig: parsed.feeConfig,
    metadataPointer: parsed.metadataPointer,
    pool: pool ? {
      address: poolAddress,
      vault,
      creator: pool.creator,
      solReserve: pool.solReserve,
      tokenReserve: pool.tokenReserve,
      virtualSol: pool.virtualSol,
      priceSol: pool.priceSol,
      liquiditySol: pool.liquiditySol,
      marketCapSol: pool.priceSol != null ? pool.priceSol * parsed.supply : null,
    } : null,
    explorer: explorerAddress(network, mint),
    ...(pool ? {} : { note: network.marketDeployed
      ? "No RoyaltyMint pool for this mint yet (token is not globally listed until a pool is created)."
      : "Market program is not deployed on mainnet yet, so no pool can exist here." }),
  };
});
