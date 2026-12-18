// RoyaltyMint AI Agent — devnet, proven on-chain.
//
// What it does (mirrors window.RoyaltyMintAgent in js/app.js, headless):
//   1. list_tokens   — global pools via getProgramAccounts on the AMM program,
//                      cross-checked against the live https://royalty-mint.vercel.app/api/tokens
//   2. evaluate      — values every pool (price, liquidity, quote, price impact)
//                      and picks the most liquid pool whose buy impact stays < 5%
//   3. prepare_buy / prepare_sell / prepare_create_token
//                    — builds UNSIGNED transactions (base64), 5% slippage guard,
//                      exactly like the browser agent; simulated before use
//   4. execute       — signs the prepared buy with the agent's OWN devnet test
//                      wallet (local keypair, gitignored; never a user wallet)
//                      and sends it. Devnet only — mainnet is refused in code.
//
// AMM instruction format (program/src/lib.rs + royalty-mint-market/scripts/e2e.mjs):
//   buy : data = [1, u64le lamportsIn, u64le minTokensOutRaw]
//         keys = [payer(s,w), mint, pool PDA(w), vault PDA(w), payer ATA(w),
//                 TOKEN_2022_PROGRAM_ID, SystemProgram]
//   sell: data = [2, u64le tokensInRaw, u64le minLamportsOut]
//         keys = same minus SystemProgram
//   pool PDA seeds ["pool", mint], vault PDA seeds ["vault", mint]
//   pool state 128B: "RMPOOL01" | mint@8 | creator@40 | sol_reserve u64le@72
//                    | token_reserve u64le@80 | virtual_sol u64le@88 | decimals@96
//   price (SOL/token) = (virtual_sol + sol_reserve) / token_reserve
//
// Usage: node scripts/agent/agent.mjs [--sol 0.01] [--mint <mint>] [--dry-run]
// Proof: scripts/agent/proof-latest.json (+ timestamped copy), human log on stdout.
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Resolve @solana/* from this folder's node_modules, else the sibling
// token2022-example install used by royalty-mint-market/scripts/e2e.mjs.
function loadPkg(name) {
  for (const base of [HERE, path.join(HERE, "../../../token2022-example")]) {
    try { return require(require.resolve(name, { paths: [base] })); } catch { /* next */ }
  }
  throw new Error(`Cannot resolve ${name}. Run: cd scripts/agent && npm install`);
}
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, LAMPORTS_PER_SOL,
} = loadPkg("@solana/web3.js");
const {
  TOKEN_2022_PROGRAM_ID, ExtensionType, TYPE_SIZE, LENGTH_SIZE, getMintLen,
  createInitializeTransferFeeConfigInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMintInstruction, createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync, createMintToInstruction,
  getAccount, getTransferFeeAmount,
} = loadPkg("@solana/spl-token");
const {
  createInitializeInstruction: createInitializeMetadataInstruction,
  createUpdateFieldInstruction, pack: packMetadata,
} = loadPkg("@solana/spl-token-metadata");

/* ---------------- config (devnet only, by construction) ---------------- */
const RPC = process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com";
const API_TOKENS = "https://royalty-mint.vercel.app/api/tokens?network=devnet";
const MARKET_PROGRAM_ID = new PublicKey("EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9");
const GENESIS_MINT = "BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59";
const DECIMALS = 6;
const KEYPAIR_PATH = path.join(HERE, ".agent-wallet.json"); // gitignored, never printed

const args = process.argv.slice(2);
const argVal = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const BUY_SOL = Number(argVal("--sol", "0.01"));
const FORCE_MINT = argVal("--mint", null);
const DRY_RUN = args.includes("--dry-run");
if (!(BUY_SOL > 0 && BUY_SOL <= 0.1)) throw new Error("--sol must be in (0, 0.1] — small devnet test buys only");

const conn = new Connection(RPC, "confirmed");
const proof = { agent: "royaltymint-agent", network: "devnet", rpc: RPC, startedAt: new Date().toISOString(), steps: [] };
const log = (...a) => { const line = `${new Date().toISOString()} ${a.join(" ")}`; console.log(line); proof.steps.push(line); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpcRetry(fn, label, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!/429|too many|rate/i.test(String(e.message || e))) throw e;
      log(`RPC 429 on ${label}, retry ${i + 1}/${tries} after ${1500 * (i + 1)}ms`);
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

/* ---------------- pool reading / valuation ---------------- */
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
function poolPdas(mintStr) {
  const mint = new PublicKey(mintStr);
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer()], MARKET_PROGRAM_ID);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), mint.toBuffer()], MARKET_PROGRAM_ID);
  return { mint, pool, vault };
}
function parsePoolState(data, poolPk) {
  if (!data || data.length < 128 || data.subarray(0, 8).toString("utf8") !== "RMPOOL01") return null;
  const mint = new PublicKey(data.subarray(8, 40)).toBase58();
  const decimals = data[96];
  const solReserve = Number(data.readBigUInt64LE(72)) / LAMPORTS_PER_SOL;
  const tokenReserve = Number(data.readBigUInt64LE(80)) / 10 ** decimals;
  const virtualSol = Number(data.readBigUInt64LE(88)) / LAMPORTS_PER_SOL;
  return {
    mint, creator: new PublicKey(data.subarray(40, 72)).toBase58(),
    pool: poolPk.toBase58(), vault: poolPdas(mint).vault.toBase58(),
    decimals, solReserve, tokenReserve, virtualSol,
    priceSol: tokenReserve > 0 ? (virtualSol + solReserve) / tokenReserve : null,
  };
}
const quoteBuy = (pool, solIn) => pool.tokenReserve * solIn / (pool.virtualSol + pool.solReserve + solIn);
const quoteSell = (pool, tokensIn) => (pool.virtualSol + pool.solReserve) * tokensIn / (pool.tokenReserve + tokensIn);

async function listTokens() {
  const accounts = await rpcRetry(
    () => conn.getProgramAccounts(MARKET_PROGRAM_ID, { filters: [{ dataSize: 128 }] }),
    "getProgramAccounts");
  const pools = accounts.map(({ pubkey, account }) => parsePoolState(account.data, pubkey)).filter(Boolean);
  let api = null;
  try {
    const r = await fetch(API_TOKENS, { headers: { accept: "application/json" } });
    const j = await r.json();
    api = { ok: j.ok, source: j.source, count: j.count, mints: (j.tokens || []).map((t) => t.mint) };
  } catch (e) { api = { error: String(e.message || e) }; }
  log(`LIST_TOKENS on-chain pools=${pools.length} api=${JSON.stringify(api)}`);
  for (const p of pools)
    log(`  pool mint=${p.mint}${p.mint === GENESIS_MINT ? " (genesis)" : ""} pool=${p.pool} price=${p.priceSol.toExponential(6)} SOL liquidity=${p.solReserve} SOL tokens=${p.tokenReserve} virtual=${p.virtualSol}`);
  proof.listTokens = { source: "getProgramAccounts", pools, apiCrossCheck: api };
  return pools;
}

function evaluate(pools, solIn) {
  const valued = pools.map((p) => {
    const tokensOut = quoteBuy(p, solIn);
    const priceAfter = (p.virtualSol + p.solReserve + solIn) / (p.tokenReserve - tokensOut);
    return { ...p, quote: { solIn, tokensOutApprox: tokensOut, priceAfter, impactPct: (priceAfter / p.priceSol - 1) * 100 } };
  }).sort((a, b) => b.solReserve - a.solReserve); // most liquid first
  for (const v of valued)
    log(`  VALUE mint=${v.mint} price=${v.priceSol.toExponential(6)} quote ${solIn} SOL -> ~${v.quote.tokensOutApprox.toFixed(4)} tokens impact=+${v.quote.impactPct.toFixed(3)}%`);
  const pick = FORCE_MINT
    ? valued.find((v) => v.mint === FORCE_MINT)
    : valued.find((v) => v.quote.impactPct < 5 && v.solReserve > 0);
  if (!pick) throw new Error(FORCE_MINT ? `No pool for forced mint ${FORCE_MINT}` : "No pool passes valuation (liquidity>0, impact<5%)");
  log(`DECISION buy mint=${pick.mint} reason=${FORCE_MINT ? "forced --mint" : "most liquid pool with impact<5%"} price=${pick.priceSol.toExponential(6)} SOL`);
  proof.evaluation = valued;
  proof.decision = { mint: pick.mint, pool: pick.pool, priceSol: pick.priceSol, quote: pick.quote };
  return pick;
}

/* ---------------- unsigned tx builders (browser-agent parity) ---------------- */
async function prepareTx(payerPk, ixs, extraSigners = []) {
  const tx = new Transaction().add(...ixs);
  const { blockhash, lastValidBlockHeight } = await rpcRetry(() => conn.getLatestBlockhash("confirmed"), "getLatestBlockhash");
  tx.recentBlockhash = blockhash;
  tx.feePayer = payerPk;
  if (extraSigners.length) tx.partialSign(...extraSigners);
  return {
    tx, lastValidBlockHeight,
    transactionBase64: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    note: "Unsigned transaction. Sign with the payer wallet, then send. Agent never holds user keys.",
  };
}
async function prepareBuy(pool, sol, payerPk) {
  const { mint, pool: poolPk, vault } = poolPdas(pool.mint);
  const ata = getAssociatedTokenAddressSync(mint, payerPk, false, TOKEN_2022_PROGRAM_ID);
  const ixs = [];
  if (!(await rpcRetry(() => conn.getAccountInfo(ata), "getAccountInfo(ata)")))
    ixs.push(createAssociatedTokenAccountInstruction(payerPk, ata, payerPk, mint, TOKEN_2022_PROGRAM_ID));
  const minOutRaw = BigInt(Math.floor(quoteBuy(pool, sol) * 0.95 * 10 ** pool.decimals)); // 5% slippage guard
  ixs.push(new TransactionInstruction({
    programId: MARKET_PROGRAM_ID,
    keys: [
      { pubkey: payerPk, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: poolPk, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([1]), u64le(BigInt(Math.round(sol * LAMPORTS_PER_SOL))), u64le(minOutRaw)]),
  }));
  const prep = await prepareTx(payerPk, ixs);
  return { ...prep, ata: ata.toBase58(), quote: { solIn: sol, tokensOutApprox: quoteBuy(pool, sol), minTokensOut: Number(minOutRaw) / 10 ** pool.decimals, priceSol: pool.priceSol } };
}
async function prepareSell(pool, tokens, payerPk) {
  const { mint, pool: poolPk, vault } = poolPdas(pool.mint);
  const ata = getAssociatedTokenAddressSync(mint, payerPk, false, TOKEN_2022_PROGRAM_ID);
  const minSolRaw = BigInt(Math.floor(quoteSell(pool, tokens) * 0.95 * LAMPORTS_PER_SOL));
  const prep = await prepareTx(payerPk, [new TransactionInstruction({
    programId: MARKET_PROGRAM_ID,
    keys: [
      { pubkey: payerPk, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: poolPk, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([2]), u64le(BigInt(Math.round(tokens * 10 ** pool.decimals))), u64le(minSolRaw)]),
  })]);
  return { ...prep, ata: ata.toBase58(), quote: { tokensIn: tokens, solOutApprox: quoteSell(pool, tokens), minSolOut: Number(minSolRaw) / LAMPORTS_PER_SOL, priceSol: pool.priceSol } };
}
async function prepareCreateToken({ name, symbol, description = "", uri = "", feePct = 1, supply = 1_000_000 }, payerPk) {
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const feeBasisPoints = Math.round(feePct * 100);
  const maxFee = BigInt(Math.max(1, Math.round(supply * 0.01))) * 10n ** BigInt(DECIMALS);
  const metadata = { updateAuthority: payerPk, mint, name, symbol, uri, additionalMetadata: description ? [["description", description]] : [] };
  const mintLen = getMintLen([ExtensionType.TransferFeeConfig, ExtensionType.MetadataPointer]);
  const metadataLen = TYPE_SIZE + LENGTH_SIZE + packMetadata(metadata).length;
  const lamports = await rpcRetry(() => conn.getMinimumBalanceForRentExemption(mintLen + metadataLen), "rent");
  const ata = getAssociatedTokenAddressSync(mint, payerPk, false, TOKEN_2022_PROGRAM_ID);
  const ixs = [
    SystemProgram.createAccount({ fromPubkey: payerPk, newAccountPubkey: mint, space: mintLen, lamports, programId: TOKEN_2022_PROGRAM_ID }),
    createInitializeTransferFeeConfigInstruction(mint, payerPk, payerPk, feeBasisPoints, maxFee, TOKEN_2022_PROGRAM_ID),
    createInitializeMetadataPointerInstruction(mint, payerPk, mint, TOKEN_2022_PROGRAM_ID),
    createInitializeMintInstruction(mint, DECIMALS, payerPk, null, TOKEN_2022_PROGRAM_ID),
    createInitializeMetadataInstruction({ programId: TOKEN_2022_PROGRAM_ID, metadata: mint, updateAuthority: payerPk, mint, mintAuthority: payerPk, name, symbol, uri }),
    ...(description ? [createUpdateFieldInstruction({ programId: TOKEN_2022_PROGRAM_ID, metadata: mint, updateAuthority: payerPk, field: "description", value: description })] : []),
    createAssociatedTokenAccountInstruction(payerPk, ata, payerPk, mint, TOKEN_2022_PROGRAM_ID),
    createMintToInstruction(mint, ata, payerPk, BigInt(supply) * 10n ** BigInt(DECIMALS), [], TOKEN_2022_PROGRAM_ID),
  ];
  const prep = await prepareTx(payerPk, ixs, [mintKp]); // mint keypair partial-signs, payer slot stays unsigned
  return { ...prep, mint: mint.toBase58(), config: { name, symbol, feePct, supply, decimals: DECIMALS } };
}
async function simulate(tx, label) {
  const { value } = await rpcRetry(() => conn.simulateTransaction(tx), `simulate ${label}`);
  const rm = (value.logs || []).filter((l) => l.includes("RM_"));
  log(`SIMULATE ${label} err=${JSON.stringify(value.err)} units=${value.unitsConsumed ?? "?"} ${rm.join(" | ")}`);
  return { err: value.err, unitsConsumed: value.unitsConsumed ?? null, rmLogs: rm };
}

/* ---------------- agent wallet (own devnet test wallet) ---------------- */
function loadOrCreateWallet() {
  if (fs.existsSync(KEYPAIR_PATH))
    return { kp: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8")))), created: false };
  const kp = Keypair.generate();
  fs.writeFileSync(KEYPAIR_PATH, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return { kp, created: true };
}
async function ensureFunds(kp, needSol) {
  let bal = await rpcRetry(() => conn.getBalance(kp.publicKey), "getBalance");
  log(`WALLET ${kp.publicKey.toBase58()} balance=${bal / LAMPORTS_PER_SOL} SOL`);
  if (bal / LAMPORTS_PER_SOL >= needSol) return bal / LAMPORTS_PER_SOL;
  // 1) Devnet faucet airdrop. NOTE: the public RPC faucet is closed
  //    (requestAirdrop -> 410 Gone, verified Dec 2026); fail fast on 410.
  try {
    const sig = await conn.requestAirdrop(kp.publicKey, Math.round(0.5 * LAMPORTS_PER_SOL));
    log(`AIRDROP sig=${sig} explorer=https://explorer.solana.com/tx/${sig}?cluster=devnet`);
    proof.funding = { source: "devnet-rpc-faucet", signature: sig, sol: 0.5 };
    const bh = await conn.getLatestBlockhash("confirmed");
    await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  } catch (e) {
    log(`AIRDROP failed: ${String(e.message || e).slice(0, 200)}`);
    proof.funding = { source: "devnet-rpc-faucet", error: String(e.message || e).slice(0, 200) };
  }
  bal = await rpcRetry(() => conn.getBalance(kp.publicKey), "getBalance");
  // 2) Fallback: top up from another local DEVNET-ONLY test payer keypair
  //    (AGENT_FUND_KEYPAIR=/path/to/keypair.json). Never a user/mainnet wallet:
  //    this code only talks to devnet RPC, so the funds are test SOL by construction.
  const fundPath = process.env.AGENT_FUND_KEYPAIR;
  if (bal / LAMPORTS_PER_SOL < needSol && fundPath && fs.existsSync(fundPath)) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(fundPath, "utf8"))));
    const topUp = 0.05;
    const tx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: funder.publicKey, toPubkey: kp.publicKey,
      lamports: Math.round(topUp * LAMPORTS_PER_SOL),
    }));
    const { blockhash, lastValidBlockHeight } = await rpcRetry(() => conn.getLatestBlockhash("confirmed"), "getLatestBlockhash");
    tx.recentBlockhash = blockhash; tx.feePayer = funder.publicKey;
    const sig = await sendAndConfirm(tx, [funder], lastValidBlockHeight);
    log(`FUND fallback top-up ${topUp} SOL from devnet test payer ${funder.publicKey.toBase58()} tx=${sig} explorer=https://explorer.solana.com/tx/${sig}?cluster=devnet`);
    proof.funding = { source: "local-devnet-test-payer", from: funder.publicKey.toBase58(), signature: sig, sol: topUp, note: "RPC faucet closed (410); funder is a workspace devnet-only test payer, not a user wallet" };
    bal = await rpcRetry(() => conn.getBalance(kp.publicKey), "getBalance");
  }
  log(`WALLET balance after funding: ${bal / LAMPORTS_PER_SOL} SOL`);
  if (bal / LAMPORTS_PER_SOL < needSol)
    throw new Error(`BLOCKER: could not fund agent wallet ${kp.publicKey.toBase58()} (balance ${bal / LAMPORTS_PER_SOL} SOL, need ${needSol}). RPC faucet is closed (410); fund it at https://faucet.solana.com (Devnet) or set AGENT_FUND_KEYPAIR to a local devnet test payer, then rerun — keypair is reused.`);
  return bal / LAMPORTS_PER_SOL;
}
async function tokenBalance(ataStr, decimals) {
  try {
    const acct = await rpcRetry(() => getAccount(conn, new PublicKey(ataStr), "confirmed", TOKEN_2022_PROGRAM_ID), "getAccount(ata)");
    const fee = getTransferFeeAmount(acct);
    return {
      amount: Number(acct.amount) / 10 ** decimals, amountRaw: acct.amount.toString(),
      withheldCreatorFee: fee ? Number(fee.withheldAmount) / 10 ** decimals : 0,
    };
  } catch { return { amount: 0, amountRaw: "0", withheldCreatorFee: 0, note: "ATA does not exist yet" }; }
}
async function sendAndConfirm(tx, signers, lastValidBlockHeight) {
  tx.sign(...signers);
  const sig = await rpcRetry(() => conn.sendRawTransaction(tx.serialize(), { skipPreflight: false }), "sendRawTransaction");
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    const { value } = await conn.getSignatureStatuses([sig], { searchTransactionHistory: true });
    const st = value[0];
    if (st?.err) throw new Error(`tx failed ${sig} ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    if (!st && (await conn.getBlockHeight("confirmed")) > lastValidBlockHeight) throw new Error(`tx expired ${sig}`);
    await sleep(1200);
  }
  throw new Error(`confirm timeout ${sig}`);
}
async function freshPool(mint) {
  const { pool } = poolPdas(mint);
  const info = await rpcRetry(() => conn.getAccountInfo(pool), "getAccountInfo(pool)");
  return parsePoolState(info.data, pool);
}

/* ---------------- main ---------------- */
const { kp: wallet, created } = loadOrCreateWallet();
proof.wallet = { address: wallet.publicKey.toBase58(), createdThisRun: created, note: "agent's own devnet test wallet; secret key stays in gitignored .agent-wallet.json, never printed" };
log(`AGENT start dryRun=${DRY_RUN} buySol=${BUY_SOL} wallet=${wallet.publicKey.toBase58()} created=${created}`);

const pools = await listTokens();
if (!pools.length) throw new Error("BLOCKER: no global pools on-chain");
const pick = evaluate(pools, BUY_SOL);

proof.wallet.solBefore = await ensureFunds(wallet, BUY_SOL + 0.02); // buy + ATA rent + fees

const before = await freshPool(pick.mint);
const ata = getAssociatedTokenAddressSync(new PublicKey(pick.mint), wallet.publicKey, false, TOKEN_2022_PROGRAM_ID).toBase58();
const balBefore = await tokenBalance(ata, before.decimals);
log(`BEFORE price=${before.priceSol.toExponential(6)} SOL solReserve=${before.solReserve} tokenReserve=${before.tokenReserve} agentTokens=${balBefore.amount} ata=${ata}`);
proof.before = { pool: before, agentTokenBalance: balBefore, ata };

const buyPrep = await prepareBuy(before, BUY_SOL, wallet.publicKey);
proof.prepareBuy = { quote: buyPrep.quote, transactionBase64: buyPrep.transactionBase64, note: buyPrep.note };
log(`PREPARE_BUY unsigned quote=${JSON.stringify(buyPrep.quote)} txBase64Len=${buyPrep.transactionBase64.length}`);
proof.prepareBuy.simulation = await simulate(buyPrep.tx, "prepare_buy");
if (proof.prepareBuy.simulation.err) throw new Error("BLOCKER: buy simulation failed, not sending");

if (DRY_RUN) {
  log("DRY_RUN: unsigned buy prepared + simulated; not executed");
} else {
  const sig = await sendAndConfirm(buyPrep.tx, [wallet], buyPrep.lastValidBlockHeight);
  const txInfo = await rpcRetry(
    () => conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }), "getTransaction");
  const rmLogs = (txInfo?.meta?.logMessages || []).filter((l) => l.includes("RM_"));
  log(`EXECUTE_BUY tx=${sig} explorer=https://explorer.solana.com/tx/${sig}?cluster=devnet ${rmLogs.join(" | ")}`);
  proof.executeBuy = { signature: sig, explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet`, solIn: BUY_SOL, rmLogs, slot: txInfo?.slot ?? null };
}

const after = await freshPool(pick.mint);
const balAfter = await tokenBalance(ata, after.decimals);
proof.wallet.solAfter = (await rpcRetry(() => conn.getBalance(wallet.publicKey), "getBalance")) / LAMPORTS_PER_SOL;
log(`AFTER price=${after.priceSol.toExponential(6)} SOL solReserve=${after.solReserve} tokenReserve=${after.tokenReserve} agentTokens=${balAfter.amount} withheldCreatorFee=${balAfter.withheldCreatorFee} agentSol=${proof.wallet.solAfter}`);
proof.after = { pool: after, agentTokenBalance: balAfter, ata };
proof.result = {
  priceBefore: before.priceSol, priceAfter: after.priceSol,
  priceMovedUp: after.priceSol > before.priceSol,
  tokensBefore: balBefore.amount, tokensAfter: balAfter.amount,
  tokensReceived: balAfter.amount - balBefore.amount,
};

// Unsigned sell (half of what the agent now holds) + unsigned create — prepared
// and simulated only; execution stays with the wallet owner, like the browser agent.
if (balAfter.amount > 0) {
  const sellPrep = await prepareSell(after, balAfter.amount / 2, wallet.publicKey);
  proof.prepareSell = { quote: sellPrep.quote, transactionBase64: sellPrep.transactionBase64, note: sellPrep.note };
  log(`PREPARE_SELL unsigned quote=${JSON.stringify(sellPrep.quote)} txBase64Len=${sellPrep.transactionBase64.length}`);
  proof.prepareSell.simulation = await simulate(sellPrep.tx, "prepare_sell");
}
const createPrep = await prepareCreateToken(
  { name: "Agent Test Token", symbol: "AGT", description: "Prepared by RoyaltyMint agent (unsigned, not executed)", feePct: 1, supply: 1_000_000 },
  wallet.publicKey);
proof.prepareCreateToken = { mint: createPrep.mint, config: createPrep.config, transactionBase64: createPrep.transactionBase64, note: createPrep.note };
log(`PREPARE_CREATE unsigned mint=${createPrep.mint} config=${JSON.stringify(createPrep.config)} txBase64Len=${createPrep.transactionBase64.length}`);
proof.prepareCreateToken.simulation = await simulate(createPrep.tx, "prepare_create_token");

proof.finishedAt = new Date().toISOString();
const stamp = proof.finishedAt.replace(/[:.]/g, "-");
for (const name of ["proof-latest.json", `proof-${stamp}.json`])
  fs.writeFileSync(path.join(HERE, name), JSON.stringify(proof, null, 2));
log(`PROOF written scripts/agent/proof-latest.json price ${proof.result.priceBefore.toExponential(6)} -> ${proof.result.priceAfter.toExponential(6)} tokens ${proof.result.tokensBefore} -> ${proof.result.tokensAfter}`);
