"use strict";
/** GET /api/portfolio/[wallet]?network=devnet
 *  SOL balance + all Token-2022 token accounts owned by the wallet,
 *  enriched with mint name/symbol/fee where readable. */
const {
  withApi, getNetwork, getParam, parsePubkey, rpc, rpcMultipleAccounts,
  accountData, parseTokenAccount, parseMintAccount, explorerAddress,
  TOKEN_2022_PROGRAM_ID, LAMPORTS_PER_SOL,
} = require("../_lib");

module.exports = withApi({ methods: ["GET"] }, async (req) => {
  const network = getNetwork(req);
  const wallet = getParam(req, "wallet");
  parsePubkey(wallet, "wallet");

  const [balance, tokenAccounts] = await Promise.all([
    rpc(network, "getBalance", [wallet, { commitment: "confirmed" }]),
    rpc(network, "getTokenAccountsByOwner", [
      wallet, { programId: TOKEN_2022_PROGRAM_ID },
      { encoding: "base64", commitment: "confirmed" },
    ]),
  ]);
  const lamports = balance && typeof balance.value === "number" ? balance.value : null;
  const accounts = ((tokenAccounts && tokenAccounts.value) || [])
    .map((a) => ({ address: a.pubkey, parsed: parseTokenAccount(accountData(a.account)) }))
    .filter((a) => a.parsed);

  const mintAddresses = [...new Set(accounts.map((a) => a.parsed.mint))];
  const mintInfos = mintAddresses.length
    ? await rpcMultipleAccounts(network, mintAddresses) : [];
  const mintByAddress = new Map(mintAddresses.map((m, i) => [
    m, mintInfos[i] ? parseMintAccount(accountData(mintInfos[i]), mintInfos[i].owner) : null,
  ]));

  const tokens = accounts.map((a) => {
    const mint = mintByAddress.get(a.parsed.mint);
    const decimals = mint ? mint.decimals : null;
    const amountRaw = BigInt(a.parsed.amountRaw);
    return {
      tokenAccount: a.address,
      mint: a.parsed.mint,
      name: mint ? mint.name : null,
      symbol: mint ? mint.symbol : null,
      decimals,
      amountRaw: a.parsed.amountRaw,
      amount: decimals != null ? Number(amountRaw) / 10 ** decimals : null,
      withheldAmountRaw: a.parsed.withheldAmountRaw,
      withheldAmount: decimals != null && a.parsed.withheldAmountRaw != null
        ? Number(BigInt(a.parsed.withheldAmountRaw)) / 10 ** decimals : null,
      feeBps: mint && mint.feeConfig ? mint.feeConfig.feeBps : null,
    };
  }).sort((x, y) => (y.amount || 0) - (x.amount || 0));

  return {
    network: network.key,
    wallet,
    solBalance: lamports != null ? lamports / LAMPORTS_PER_SOL : null,
    lamports,
    tokenAccountCount: tokens.length,
    tokens,
    explorer: explorerAddress(network, wallet),
  };
});
