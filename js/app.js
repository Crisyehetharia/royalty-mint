// RoyaltyMint — LIVE on Solana devnet AND mainnet. Real wallet, real
// Token-2022 mints. Devnet (default) = free trial, no real SOL needed.
// Mainnet = real SOL, permanent tokens, explicit confirmation required.
// No backend, no secrets: the user's wallet signs everything.
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID, ExtensionType, TYPE_SIZE, LENGTH_SIZE, getMintLen,
  createInitializeTransferFeeConfigInstruction,
  createInitializeMetadataPointerInstruction,
  createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync, createMintToInstruction,
  getMint, getTransferFeeConfig, getTokenMetadata,
  unpackAccount, getTransferFeeAmount, unpackMint, getExtensionData,
  AuthorityType, createSetAuthorityInstruction,
  createHarvestWithheldTokensToMintInstruction,
  createWithdrawWithheldTokensFromMintInstruction,
} from "@solana/spl-token";
import {
  createInitializeInstruction as createInitializeMetadataInstruction,
  createUpdateFieldInstruction, createUpdateAuthorityInstruction, pack as packMetadata, unpack as unpackTokenMetadata,
} from "@solana/spl-token-metadata";

const NETWORKS = {
  devnet: {
    key: "devnet", label: "Devnet", rpc: "https://api.devnet.solana.com",
    explorerSuffix: "?cluster=devnet", isMainnet: false,
    // Legacy key kept so tokens created before the toggle still list here.
    lsKey: "royalty-mint:tokens:v1",
  },
  mainnet: {
    key: "mainnet", label: "Mainnet", rpc: "https://api.mainnet-beta.solana.com",
    explorerSuffix: "", isMainnet: true,
    lsKey: "royalty-mint:tokens:mainnet:v1",
  },
};
// Always start on devnet: mainnet spends real SOL and must be chosen
// deliberately every visit.
let networkKey = "devnet";
/* Hard timeout on every RPC HTTP request: a hung public RPC must never
   freeze the page. AbortController aborts the fetch after 9s. */
const RPC_TIMEOUT_MS = 9000;
function rpcFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("RPC timeout")), RPC_TIMEOUT_MS);
  const upstream = opts.signal;
  if (upstream) {
    if (upstream.aborted) ctrl.abort(upstream.reason);
    else upstream.addEventListener("abort", () => ctrl.abort(upstream.reason), { once: true });
  }
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}
const makeConnection = (rpc) => new Connection(rpc, { commitment: "confirmed", fetch: rpcFetch });
let connection = makeConnection(NETWORKS.devnet.rpc);
const net = () => NETWORKS[networkKey];
const explorerAddress = (mint) => `https://explorer.solana.com/address/${mint}${net().explorerSuffix}`;
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}${net().explorerSuffix}`;
const GENESIS_MINT = "BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59"; // devnet only
// RoyaltyMint Market bonding-curve program (our own program, devnet).
// Mainnet trading stays disabled until the program is deployed there.
const MARKET_PROGRAM_ID = "EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9";
const DECIMALS = 6;
/* ALL shared mutable state up-front. Top-level init runs mid-file; any
   `let` declared below it is in the temporal dead zone when init (or an
   early click) reads it, and that ReferenceError kills every listener
   registered after the crash point. Never move these down. */
let royaltyScan = [];
let globalSeq = 0;
let globalLoading = true; // until first global load settles — hero stays skeleton, never 0-flash
let dashSeq = 0;
let chartSeq = 0;
let wizStep = 1;
let tradeSide = "buy";
const SUB_DIGITS = "₀₁₂₃₄₅₆₇₈₉";
const fmtPrice = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "0";
  if (n >= 0.001) return n.toFixed(6).replace(/\.?0+$/, "");
  // Subscript-zero style, e.g. 8.24e-7 -> 0.0₆824 (never scientific notation)
  const [mantissa, exp] = n.toExponential(2).split("e");
  const zeros = Math.max(0, -Number(exp) - 1);
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  return "0.0" + String(zeros).split("").map((d) => SUB_DIGITS[Number(d)]).join("") + digits;
};
const CROWN_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 18h18l-1.2-8.2-4.6 3.4L12 6l-3.2 7.2-4.6-3.4L3 18zm0 2h18v2H3v-2z"/></svg>';
const symLabel = (t) => (t?.symbol && t.symbol !== "—") ? "$" + t.symbol : short(t?.mint || "");
const fmtTime = (ms) => new Date(ms).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", " ·");

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString("en-US");
const short = (a) => a.slice(0, 4) + "…" + a.slice(-4);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));


/* ---------- RPC resilience: cache + retry/backoff + friendly errors ----------
   Public RPC rate-limits (429) hard when a page fires dozens of parallel
   calls. Rules here: cache plain-data results (memory + localStorage, TTL),
   dedupe in-flight calls, retry 429/network with backoff, keep showing the
   last good (stale) data instead of blanking the UI, and never show raw
   JSON / stack messages to users. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rpcMemCache = new Map();
const rpcInflight = new Map();
let rpcBusy = 0;
function setRpcLoading(on, label = "Loading on-chain data…") {
  rpcBusy = Math.max(0, rpcBusy + (on ? 1 : -1));
  const el = $("rpcStatus");
  if (!el) return;
  el.hidden = rpcBusy === 0;
  if (on && $("rpcStatusText")) $("rpcStatusText").textContent = label;
}
const loadingHTML = (label) => `<span class="spinner" aria-hidden="true"></span>${esc(label)}`;
function friendlyError(e) {
  const msg = String(e?.message || e || "");
  if (/429|too many requests|rate.?limit/i.test(msg))
    return "Solana RPC is rate-limiting us right now (HTTP 429). Showing the last good data — wait a few seconds and retry.";
  if (/failed to fetch|networkerror|load failed|timeout|timed out|econn|socket/i.test(msg))
    return "Network hiccup reaching Solana RPC. Check your connection and retry — your previous data is still shown.";
  if (/invalid public key|non-base58|invalid.*address/i.test(msg))
    return "That mint address is not a valid Solana address. Paste the full mint address (32–44 characters) and try again.";
  if (/reject|denied|cancel/i.test(msg)) return "Signature rejected in wallet — nothing was sent.";
  if (/insufficient|0x1\b/i.test(msg)) return "Insufficient balance for this transaction on the selected network.";
  return "Something went wrong talking to Solana RPC. Please retry in a few seconds.";
}
const isRetryableRpc = (e) => /429|too many requests|rate.?limit|failed to fetch|networkerror|load failed|timeout|502|503|504/i.test(String(e?.message || e || ""));
function withTimeout(promise, ms = RPC_TIMEOUT_MS + 1000) {
  return Promise.race([promise, sleep(ms).then(() => { throw new Error("RPC timeout"); })]);
}
async function rpcRetry(fn, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await withTimeout(fn()); } catch (e) {
      lastErr = e;
      if (!isRetryableRpc(e) || i === attempts - 1) throw e;
      await sleep(700 * 2 ** i + Math.random() * 400); // backoff + jitter
    }
  }
  throw lastErr;
}
function cachePeek(key) {
  const mem = rpcMemCache.get(key);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem("rm-cache:v1:" + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    rpcMemCache.set(key, parsed);
    return parsed;
  } catch { return null; }
}
function cacheStore(key, data) {
  const entry = { ts: Date.now(), data };
  rpcMemCache.set(key, entry);
  try { localStorage.setItem("rm-cache:v1:" + key, JSON.stringify(entry)); } catch { /* full */ }
  return entry;
}
/** Cached RPC read. Fresh hit = no request. Stale hit is returned instantly
    only via cachePeek by callers that render first; here stale data is the
    fallback when refresh fails, so the UI never blanks on a 429. */
async function cachedRpc(key, ttlMs, loader, label) {
  const hit = cachePeek(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  if (rpcInflight.has(key)) return rpcInflight.get(key);
  const run = (async () => {
    setRpcLoading(true, label);
    try {
      const data = await withTimeout(rpcRetry(loader), (RPC_TIMEOUT_MS + 1000) * 2 + 2000);
      cacheStore(key, data);
      return data;
    } catch (e) {
      if (hit) return hit.data; // stale-but-real beats empty
      throw e;
    } finally {
      setRpcLoading(false);
      rpcInflight.delete(key);
    }
  })();
  rpcInflight.set(key, run);
  return run;
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
function parseMintInput(value) {
  const v = String(value || "").trim();
  if (!v) throw new Error("Paste a mint address first.");
  try { return new PublicKey(v); }
  catch { throw new Error("invalid public key"); }
}

/* ---------- toast ---------- */
let toastTimer;
function toast(msg, ms = 4200) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------- wallet (Phantom / Solflare, real) ---------- */
let wallet = null; // { provider, publicKey: PublicKey, name }

function detectProvider() {
  if (window.phantom?.solana?.isPhantom) return { provider: window.phantom.solana, name: "Phantom" };
  if (window.solflare?.isSolflare) return { provider: window.solflare, name: "Solflare" };
  if (window.solana?.isPhantom) return { provider: window.solana, name: "Phantom" };
  if (window.solana) return { provider: window.solana, name: "Solana wallet" };
  return null;
}

async function refreshBalance() {
  if (!wallet) { $("walletBalance").hidden = true; return null; }
  const conn = connection, key = networkKey, pk = wallet.publicKey;
  try {
    const lamports = await cachedRpc(`balance:${key}:${pk.toBase58()}`, 20_000,
      () => conn.getBalance(pk), "Loading wallet balance…");
    // Ignore stale answers if the user switched network/account meanwhile.
    if (key === networkKey && wallet?.publicKey.equals(pk)) {
      $("walletBalance").textContent =
        (lamports / LAMPORTS_PER_SOL).toFixed(3) + ` SOL (${NETWORKS[key].label.toLowerCase()})`;
      $("walletBalance").hidden = false;
    }
    return lamports;
  } catch { return null; }
}

function setWalletUI() {
  $("connectBtn").textContent = wallet
    ? `👛 ${short(wallet.publicKey.toBase58())} · Disconnect`
    : "Connect Wallet";
  syncRescanButton?.();
  refreshBalance();
  refreshDashboard?.();
}

function showWalletInstall() {
  // One consistent choice UI for every connect button — never auto-open a
  // download tab on click.
  $("modalContent").innerHTML = `
    <div class="token-name" id="modalTitle" style="font-size:1.35rem">👛 No Solana wallet found</div>
    <p class="hint" style="margin:.7rem 0 0">RoyaltyMint needs a Solana wallet to sign transactions. Install one, then come back and tap Connect Wallet:</p>
    <div class="wallet-install">
      <a class="btn btn-primary" href="https://phantom.com/download" target="_blank" rel="noopener">Install Phantom ↗</a>
      <a class="btn" href="https://solflare.com/download" target="_blank" rel="noopener">Install Solflare ↗</a>
      <button class="btn btn-ghost" id="walletInstallClose">Not now</button>
    </div>
    <p class="hint" style="margin-top:.9rem">On mobile, open this page inside the wallet app's built-in browser so the wallet can connect.</p>`;
  $("modalBackdrop").hidden = false;
  $("walletInstallClose")?.addEventListener("click", closeModal);
}
async function connectWallet() {
  const found = detectProvider();
  if (!found) {
    showWalletInstall();
    return null;
  }
  try {
    const resp = await found.provider.connect();
    const pk = resp?.publicKey || found.provider.publicKey;
    if (!pk) throw new Error("Wallet did not return a public key");
    wallet = { provider: found.provider, name: found.name, publicKey: new PublicKey(pk.toString()) };
    found.provider.on?.("disconnect", () => { wallet = null; setWalletUI(); });
    found.provider.on?.("accountChanged", (newPk) => {
      if (newPk) { wallet.publicKey = new PublicKey(newPk.toString()); setWalletUI(); }
      else { wallet = null; setWalletUI(); }
    });
    setWalletUI();
    toast(`${found.name} connected: ${short(wallet.publicKey.toBase58())} ✅ Set your wallet network to ${net().label} to match this page.`, 6000);
    return wallet;
  } catch (e) {
    toast(friendlyError(e), 6000);
    return null;
  }
}

$("navToggle")?.addEventListener("click", () => {
  const nav = $("mainNav"), open = nav.classList.toggle("is-open");
  $("navToggle").setAttribute("aria-expanded", String(open));
  $("navToggle").textContent = open ? "✕" : "☰";
});
document.querySelectorAll("#mainNav a").forEach((a) => a.addEventListener("click", () => {
  $("mainNav")?.classList.remove("is-open");
  $("navToggle")?.setAttribute("aria-expanded", "false");
  if ($("navToggle")) $("navToggle").textContent = "☰";
}));
$("connectBtn").addEventListener("click", async () => {
  if (wallet) {
    try { await wallet.provider.disconnect(); } catch { /* already gone */ }
    wallet = null;
    setWalletUI();
    toast("Wallet disconnected");
  } else {
    await connectWallet();
  }
});

// Silent reconnect if the wallet already trusts this site.
(async () => {
  const found = detectProvider();
  if (!found) return;
  try {
    const resp = await found.provider.connect({ onlyIfTrusted: true });
    const pk = resp?.publicKey || found.provider.publicKey;
    if (pk) {
      wallet = { provider: found.provider, name: found.name, publicKey: new PublicKey(pk.toString()) };
      setWalletUI();
    }
  } catch { /* not trusted yet — user clicks Connect */ }
})();

/* ---------- token listing per network: genesis (devnet) + this browser ---------- */
function loadLocalTokens(lsKey = net().lsKey) {
  try { return JSON.parse(localStorage.getItem(lsKey)) || []; } catch { return []; }
}
function saveLocalToken(t, lsKey = net().lsKey) {
  const list = loadLocalTokens(lsKey).filter((x) => x.mint !== t.mint);
  list.unshift(t);
  try { localStorage.setItem(lsKey, JSON.stringify(list)); } catch { /* storage full (image) */ }
}

const genesis = {
  mint: GENESIS_MINT, name: "RoyaltyMint Genesis", symbol: "GENESIS",
  desc: "Our first live devnet mint: 1% transfer fee, minted 1,000, transferred 100 → 99 arrived, fee harvested back.",
  image: "", creator: "alifuru", createdAt: 0, genesis: true,
  fee: null, supply: null,
};
let tokens = [];
let globalTokens = []; // discovered on-chain from market program pools (public)
let globalSource = null; // "getProgramAccounts" | "program-history" | null
function rebuildTokens() {
  // GLOBAL listing, no backend: every pool account owned by our market
  // program is a public token, readable by any browser via RPC. Tokens
  // created in this browser that have no pool yet stay LOCAL (labelled)
  // until their creator opens a pool — creating a pool = publishing.
  const byMint = new Map();
  const put = (t, flags) => {
    const prev = byMint.get(t.mint) || {};
    const merged = { ...prev, ...t, ...flags,
      global: !!(prev.global || flags.global), local: !!(prev.local || flags.local),
      image: t.image || prev.image || "", desc: t.desc || prev.desc || "",
      name: t.name || prev.name, symbol: t.symbol || prev.symbol };
    // A refresh must never blank data we already have (RPC 429 flicker).
    for (const k of ["fee", "supply", "decimals", "price", "volume", "liquiditySol", "holders", "mintWithheld", "withdrawAuthority", "pool"])
      if (merged[k] == null && prev[k] != null) merged[k] = prev[k];
    if ((!merged.trades || !merged.trades.length) && prev.trades?.length) merged.trades = prev.trades;
    byMint.set(t.mint, merged);
  };
  for (const t of globalTokens) put(t, { global: true });
  if (!net().isMainnet) put(genesis, { global: true }); // genesis pool verified on-chain
  for (const t of loadLocalTokens()) put(t, { local: true });
  tokens = [...byMint.values()];
}

/* Batched, cached enrichment: ONE getMultipleAccountsInfo for all mints
   (supply/fee/metadata parsed locally), ONE for all pool accounts, trades
   cached per mint and fetched with limited concurrency. This replaces the
   old per-token fan-out (4+ requests/token in parallel) that tripped 429s. */
let enriching = false;
function parseMintAccount(t, mintPk, info) {
  if (!info) return;
  try {
    const mintInfo = unpackMint(mintPk, info, TOKEN_2022_PROGRAM_ID);
    t.supply = Number(mintInfo.supply) / 10 ** mintInfo.decimals;
    t.decimals = mintInfo.decimals;
    const feeCfg = getTransferFeeConfig(mintInfo);
    if (feeCfg) {
      t.fee = feeCfg.newerTransferFee.transferFeeBasisPoints / 100;
      t.withdrawAuthority = feeCfg.withdrawWithheldAuthority?.toBase58() || null;
      t.mintWithheld = Number(feeCfg.withheldAmount) / 10 ** mintInfo.decimals;
    }
    try {
      const ext = getExtensionData(ExtensionType.TokenMetadata, mintInfo.tlvData);
      if (ext) {
        const meta = unpackTokenMetadata(ext);
        if (meta?.name && !t.genesis) { t.name = meta.name; t.symbol = meta.symbol || t.symbol; }
        const metaDesc = meta?.additionalMetadata?.find(([k]) => k === "description")?.[1];
        if (!t.desc && metaDesc) t.desc = metaDesc;
        if (!t.image && meta?.uri && /^https:\/\//.test(meta.uri)) t.image = meta.uri;
      }
    } catch { /* mint without metadata extension */ }
  } catch { /* not a Token-2022 mint account */ }
  if (/^Creator token /.test(t.name || "")) t.name = "Unnamed token";
  if (!t.name) t.name = t.mint === GENESIS_MINT ? "RoyaltyMint Genesis" : "Unnamed token";
  if (!t.symbol) t.symbol = t.mint === GENESIS_MINT ? "GENESIS" : "—";
  if (!t.desc && t.global) t.desc = "Public token listed from its on-chain pool. No description metadata on this mint.";
}
async function enrichTokens(list, conn = connection, key = networkKey) {
  if (!list.length) return list;
  // Restore last-known values from cache first so cards never flash "…".
  for (const t of list) {
    const hit = cachePeek(`token:${key}:${t.mint}`);
    if (hit?.data) for (const [k, v] of Object.entries(hit.data)) if (t[k] == null && v != null) t[k] = v;
  }
  try {
    const mintKeys = list.map((t) => new PublicKey(t.mint));
    const infos = await rpcRetry(() => conn.getMultipleAccountsInfo(mintKeys));
    list.forEach((t, i) => parseMintAccount(t, mintKeys[i], infos[i]));
    if (!NETWORKS[key].isMainnet) {
      const poolKeys = list.map((t) => poolPdasSafe(t.mint).pool);
      const poolInfos = await rpcRetry(() => conn.getMultipleAccountsInfo(poolKeys));
      list.forEach((t, i) => {
        const pool = poolInfos[i] ? parsePoolState(poolInfos[i].data, poolKeys[i]) : null;
        if (pool) { t.pool = pool; t.price = pool.price; t.liquiditySol = pool.solReserve; }
        else if (!t.pool) { t.price = null; }
      });
      const pooled = list.filter((t) => t.pool);
      await mapLimit(pooled, 2, async (t) => {
        const trades = await fetchTrades(t.mint, conn).catch(() => t.trades || []);
        if (trades.length || !t.trades?.length) t.trades = trades;
        t.volume = (t.trades || []).reduce((sum, x) => sum + x.sol, 0);
      });
      for (const t of list) if (!t.pool) { t.trades = t.trades || []; t.volume = t.volume ?? 0; }
    }
    for (const t of list) cacheStore(`token:${key}:${t.mint}`, {
      fee: t.fee ?? null, supply: t.supply ?? null, decimals: t.decimals ?? null,
      price: t.price ?? null, volume: t.volume ?? null, liquiditySol: t.pool?.solReserve ?? t.liquiditySol ?? null, name: t.name, symbol: t.symbol,
      desc: t.desc || "", image: t.image || "", mintWithheld: t.mintWithheld ?? null,
      withdrawAuthority: t.withdrawAuthority ?? null,
    });
  } catch { /* keep last-known values; friendly notice handled by callers */ }
  return list;
}
async function enrichOnChain(t, conn = connection) {
  await enrichTokens([t], conn);
  return t;
}
function enrichAndRender() {
  const conn = connection, key = networkKey, list = tokens;
  enriching = true; renderGrid();
  enrichTokens(list, conn, key).then(() => {
    enriching = false;
    if (key === networkKey) { renderGrid(); refreshDashboard?.(); }
  }).catch(() => { enriching = false; if (key === networkKey) renderGrid(); });
}

function cardHTML(t) {
  const img = t.image
    ? `<img class="token-img" src="${esc(t.image)}" alt="" style="object-fit:cover">`
    : `<div class="token-img token-img-crown">${CROWN_SVG}</div>`;
  return `
  <article class="token-card" data-mint="${esc(t.mint)}" tabindex="0" role="button" aria-label="View ${esc(t.name)} details">
    <div class="token-top">${img}
      <div>
        <div class="token-name">${esc(t.name || short(t.mint))}${t.genesis ? ' <span class="fee-pill">GENESIS</span>' : ""} ${t.global ? '<span class="global-pill">GLOBAL</span>' : '<span class="local-pill">LOCAL</span>'}</div>
        <div class="token-symbol">${esc(symLabel(t))} · ${net().label.toLowerCase()}${t.global ? " · public pool on-chain" : " · this browser only"}</div>
      </div>
    </div>
    <p class="token-desc">${esc(t.desc || "")}</p>
    ${t.global ? "" : `<p class="hint local-note">Local only — not public yet. <strong>Create a pool to go public</strong> (tap this token).</p>`}
    <div class="token-meta">
      <span>Creator fee</span><strong><span class="fee-pill">${t.fee == null ? "loading…" : t.fee.toFixed(1) + "%"}</span></strong>
      <span>Supply (on-chain)</span><strong>${t.supply == null ? "loading…" : fmt(Math.round(t.supply))}</strong>
      <span>Mint</span><strong>${short(t.mint)}</strong>
      <span>Pool price</span><strong>${t.price == null ? (net().isMainnet ? "mainnet soon" : "no pool yet") : fmtPrice(t.price) + " SOL"}</strong>
      <span>Market cap</span><strong>${t.price != null && t.supply ? (t.price * t.supply).toFixed(4) + " SOL" : "—"}</strong>
      <span>Trade volume</span><strong>${t.volume == null ? "loading…" : t.volume.toFixed(4) + " SOL"}</strong>
    </div>
    <canvas class="spark" data-spark="${esc(t.mint)}" width="440" height="44" aria-hidden="true"></canvas>
  </article>`;
}

function renderGrid() {
  const q = $("searchInput").value.trim().toLowerCase();
  const sort = $("sortSelect").value;
  let list = tokens.filter((t) => !q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q) || t.mint.toLowerCase().includes(q));
  if (sort === "royalty" || sort === "fee") list = [...list].sort((a, b) => (b.fee ?? -1) - (a.fee ?? -1));
  else if (sort === "volume") list = [...list].sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1));
  else if (sort === "trending") list = [...list].sort((a, b) => ((b.volume ?? 0) - (a.volume ?? 0)) || ((b.createdAt || 0) - (a.createdAt || 0)));
  else if (sort === "supply") list = [...list].sort((a, b) => (b.supply ?? -1) - (a.supply ?? -1));
  else list = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const SORT_TITLES = { trending: "Trending", newest: "Newest", volume: "Highest Volume", royalty: "Top Royalty", fee: "Top Royalty" };
  if ($("trendTitle")) $("trendTitle").textContent = SORT_TITLES[sort] || "Trending";
  const stillLoading = enriching || globalLoading;
  $("tokenGrid").innerHTML = list.length ? list.map(cardHTML).join("")
    : (stillLoading ? `<div class="card empty">${loadingHTML("Loading tokens from Solana RPC…")}</div>` : "");
  $("noTokensState").hidden = tokens.length > 0 || stillLoading;
  $("emptyState").hidden = !(tokens.length > 0 && list.length === 0);
  const heroReady = tokens.length > 0 || !stillLoading;
  for (const id of ["statTokens", "statPools"]) $(id)?.classList.toggle("is-skeleton", !heroReady);
  if (heroReady) {
    $("statTokens").textContent = tokens.filter((t) => t.global).length;
    if ($("statPools")) $("statPools").textContent = net().isMainnet ? "0" : tokens.filter((t) => t.pool).length;
  }
  /* Hero volume gets the same skeleton/cache treatment as token/pool
     counts: volume is only known once every pooled token's trades are
     read, so never paint the partial sum (0.000) first. Show the
     last-known cached volume instantly, skeleton on first visit, and
     cache each settled value per network. */
  const volEl = $("statVolume");
  if (volEl) {
    const pooled = tokens.filter((t) => t.pool);
    const volumeKnown = !stillLoading
      || (!globalLoading && pooled.length > 0 && pooled.every((t) => t.volume != null));
    if (volumeKnown) {
      const volume = tokens.reduce((sum, t) => sum + (t.volume || 0), 0);
      volEl.classList.remove("is-skeleton");
      volEl.textContent = volume.toFixed(3);
      cacheStore(`hero-volume:${networkKey}`, volume);
    } else {
      const cachedVolume = cachePeek(`hero-volume:${networkKey}`)?.data;
      if (typeof cachedVolume === "number" && Number.isFinite(cachedVolume)) {
        volEl.classList.remove("is-skeleton");
        volEl.textContent = cachedVolume.toFixed(3);
      } else {
        volEl.classList.add("is-skeleton");
        volEl.textContent = " ";
      }
    }
  }
  if ($("statPoolsLabel")) $("statPoolsLabel").textContent = `live pools (${net().label.toLowerCase()})`;
  drawSparklines();
  renderTrendTable(list);
  renderNexumPanels();
  renderMyTokens();
  const tickItems = tokens.filter((t) => t.pool && t.price != null).map((t) =>
    `<span class="tick-item"><b>${esc(symLabel(t))}</b> ${fmtPrice(t.price)} SOL <i>${t.fee == null ? "" : t.fee.toFixed(1) + "% fee"}</i></span>`);
  const tick = tickItems.length
    ? tickItems.join("")
    : `<span class="tick-item">RoyaltyMint on Solana ${net().label.toLowerCase()} — <b>Create. Earn. Grow.</b></span>`;
  // Repeat only enough to fill the marquee; a short list stays static, not duplicated redup.
  const repeats = tickItems.length >= 4 ? 2 : 1;
  $("tickerTrack").innerHTML = tick.repeat(repeats);
  $("tickerTrack").classList.toggle("is-static", repeats === 1);
}
function pctChange(t, hours) {
  const trades = (t.trades || []).filter((x) => x.price > 0);
  if (trades.length < 2) return null;
  const latest = trades[trades.length - 1];
  const cutoff = latest.time - hours * 3600;
  const before = [...trades].reverse().find((x) => x.time <= cutoff);
  if (!before || before === latest) return null; // not enough real history
  return (latest.price / before.price - 1) * 100;
}
const pctCell = (v) => v == null ? '<span class="pct-none">—</span>'
  : `<span class="${v >= 0 ? "pct-up" : "pct-down"}">${v >= 0 ? "+" : ""}${v.toFixed(2)}%</span>`;
function ageLabel(t) {
  const start = t.createdAt ? t.createdAt / 1000 : (t.trades?.[0]?.time || 0);
  if (!start) return "—";
  const s = Math.max(0, Date.now() / 1000 - start);
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
  if (s < 86400) return Math.round(s / 3600) + "h";
  return Math.round(s / 86400) + "d";
}
function renderTrendTable(list) {
  const body = $("trendBody"); if (!body) return;
  body.innerHTML = list.length ? list.map((t) => `<tr data-mint="${esc(t.mint)}">
    <td><div class="trend-proj">${t.image ? `<img src="${esc(t.image)}" alt="">` : `<div class="token-img token-img-crown">${CROWN_SVG}</div>`}
      <div><strong>${esc(t.name || short(t.mint))}</strong> ${t.global ? '<span class="global-pill">GLOBAL</span>' : '<span class="local-pill">LOCAL</span>'}<br><span class="hint">${esc(symLabel(t))} · fee ${t.fee == null ? "loading…" : t.fee.toFixed(1) + "%"}</span></div></div></td>
    <td>${t.price == null ? "—" : fmtPrice(t.price) + " SOL"}</td>
    <td>${t.price != null && t.supply ? (t.price * t.supply).toFixed(4) + " SOL" : "—"}</td>
    <td>${t.volume == null ? "—" : t.volume.toFixed(4) + " SOL"}</td>
    <td>${(t.pool?.solReserve ?? t.liquiditySol) == null ? "—" : (t.pool?.solReserve ?? t.liquiditySol).toFixed(4) + " SOL"}</td>
    <td>${pctCell(pctChange(t, 1))}</td><td>${pctCell(pctChange(t, 6))}</td><td>${pctCell(pctChange(t, 24))}</td>
    <td>${t.trades ? t.trades.length : "—"}</td><td>${ageLabel(t)}</td></tr>`).join("")
    : '<tr><td colspan="10" class="hint">No tokens match — create the first one and open its pool to go public</td></tr>';
  body.querySelectorAll("tr[data-mint]").forEach((row) =>
    row.addEventListener("click", () => openModal(tokens.find((t) => t.mint === row.dataset.mint))));
}
function renderNexumPanels() {
  const cards = $("dashMarketCards"), panel = $("dashPricePanel");
  const pooled = tokens.filter((t) => t.pool && t.price != null)
    .sort((a, b) => (b.volume || 0) - (a.volume || 0));
  if (cards) cards.innerHTML = pooled.length ? pooled.slice(0, 3).map((t) => {
    const pct = pctChange(t, 24);
    return `<article class="market-card" data-mint="${esc(t.mint)}">
      <div class="mc-head"><span class="mc-sym">${esc(symLabel(t))}</span>${pctCell(pct)}</div>
      <strong>${fmtPrice(t.price)} SOL</strong>
      <div class="hint">mcap ${t.supply ? (t.price * t.supply).toFixed(4) : "—"} SOL · vol ${(t.volume || 0).toFixed(4)} SOL · fee ${t.fee == null ? "loading…" : t.fee.toFixed(1) + "%"}</div>
      <canvas class="spark" data-spark="${esc(t.mint)}" width="440" height="44" aria-hidden="true"></canvas></article>`;
  }).join("") : '<p class="hint">No live pools on this network yet — market cards appear from real pool prices.</p>';
  if (panel) panel.innerHTML = pooled.length ? pooled.map((t) => `<div class="price-row" data-mint="${esc(t.mint)}">
      <span><strong>${esc(symLabel(t))}</strong> <span class="hint">${esc(t.name || "")}</span></span>
      <span>${fmtPrice(t.price)} SOL ${pctCell(pctChange(t, 24))} <span class="hint">24H</span></span></div>`).join("")
    : '<p class="hint">No global pool prices yet on this network.</p>';
  document.querySelectorAll("#dashMarketCards [data-mint], #dashPricePanel [data-mint]").forEach((el) =>
    el.addEventListener("click", () => openModal(tokens.find((t) => t.mint === el.dataset.mint))));
  drawSparklines();
}
$("searchInput").addEventListener("input", renderGrid);
$("sortSelect").addEventListener("change", renderGrid);

/* ---------- detail modal ---------- */
function openModal(t) {
  $("modalContent").innerHTML = `
    <div class="token-top">
      ${t.image ? `<img class="token-img" src="${esc(t.image)}" alt="" style="width:64px;height:64px;object-fit:cover">`
                : `<div class="token-img token-img-crown" style="width:64px;height:64px">${CROWN_SVG}</div>`}
      <div>
        <div class="token-name" id="modalTitle" style="font-size:1.4rem">${esc(t.name || short(t.mint))} ${t.global ? '<span class="global-pill">GLOBAL</span>' : '<span class="local-pill">LOCAL</span>'}</div>
        <div class="token-symbol">${esc(symLabel(t))} · Solana ${net().label.toLowerCase()}${t.global ? " · listed publicly from its on-chain pool" : " · local only — create a pool to go public"}</div>
      </div>
    </div>
    <p class="token-desc" style="min-height:0;margin:.6rem 0 1rem">${esc(t.desc || "")}</p>
    <ul class="preview-list">
      <li><span>Creator fee (unbypassable)</span><strong id="modalFee">${t.fee == null ? loadingHTML("reading mint…") : t.fee.toFixed(1) + "% per transfer"}</strong></li>
      <li><span>Supply (on-chain)</span><strong id="modalSupply">${t.supply == null ? loadingHTML("reading mint…") : fmt(Math.round(t.supply))}</strong></li>
      <li><span>Standard</span><strong>Token-2022 TransferFee</strong></li>
      <li><span>Mint</span><strong style="word-break:break-all">${esc(t.mint)}</strong></li>
    </ul>
    <div class="chart-box">
      <div class="chart-head"><strong id="chartTitle">Price (bonding curve)</strong><span id="chartStatus">Loading from RPC…</span></div>
      <canvas id="activityChart" class="activity-chart" width="440" height="180" aria-label="Price candlestick chart from real pool trades"></canvas>
      <p class="hint" id="chartHint">Candles are built from real RoyaltyMint Market trades parsed from on-chain program logs.</p>
    </div>
    <div class="trade-box" id="tradeBox"><p class="hint">${loadingHTML("Loading market from RPC…")}</p></div>
    <a class="btn btn-primary btn-block" style="text-align:center" target="_blank" rel="noopener"
       href="${esc(explorerAddress(t.mint))}">View on Solana Explorer ↗</a>
    <p class="hint center" style="margin-top:.6rem">${net().isMainnet ? "Mainnet token — real, permanent. Trading opens after the market program is deployed to mainnet." : "Devnet token, no real value. Trade it on the bonding curve above."}</p>`;
  $("modalBackdrop").hidden = false;
  // Fill fee/supply even if the card had not enriched yet (or RPC hiccuped).
  enrichOnChain(t).then(() => {
    if ($("modalBackdrop").hidden) return;
    if ($("modalFee")) $("modalFee").textContent = t.fee == null ? "unavailable (RPC busy — reopen to retry)" : t.fee.toFixed(1) + "% per transfer";
    if ($("modalSupply")) $("modalSupply").textContent = t.supply == null ? "unavailable (RPC busy — reopen to retry)" : fmt(Math.round(t.supply));
  }).catch(() => {});
  loadMarket(t);
}
function closeModal() { $("modalBackdrop").hidden = true; }

/* ---------- candlestick: on-chain transfer activity (NOT price) ---------- */
// Real data only: recent signatures for the mint, parsed token-balance
// changes for this mint = tokens moved per transaction. No pool exists,
// so there is no market price to chart — candles aggregate transfer volume.
async function loadActivityChart(t) {
  const seq = ++chartSeq, conn = connection, key = networkKey;
  const status = () => $("chartStatus");
  try {
    const sigs = await rpcRetry(() => conn.getSignaturesForAddress(new PublicKey(t.mint), { limit: 30 }));
    const ok = sigs.filter((s) => !s.err && s.blockTime);
    if (!ok.length) { if (seq === chartSeq && status()) status().textContent = "No on-chain transfers yet"; drawCandles([]); return; }
    // Public RPC has no batch parsed-transactions method; fetch per signature.
    const txs = await mapLimit(ok, 4, (s) =>
      rpcRetry(() => conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 })).catch(() => null));
    if (seq !== chartSeq || key !== networkKey) return; // modal/network changed
    const events = [];
    txs.forEach((tx, i) => {
      if (!tx?.meta) return;
      const pre = new Map((tx.meta.preTokenBalances || []).filter((b) => b.mint === t.mint)
        .map((b) => [b.accountIndex, b.uiTokenAmount.uiAmount || 0]));
      let moved = 0;
      for (const b of tx.meta.postTokenBalances || []) {
        if (b.mint !== t.mint) continue;
        const diff = (b.uiTokenAmount.uiAmount || 0) - (pre.get(b.accountIndex) || 0);
        if (diff > 0) moved += diff; // inflow side = tokens received/minted
      }
      if (moved > 0) events.push({ time: ok[i].blockTime, amount: moved });
    });
    events.sort((a, b) => a.time - b.time);
    if (!events.length) { if (status()) status().textContent = "No token transfers found in recent history"; drawCandles([]); return; }
    const candles = toCandles(events);
    if (status()) status().textContent =
      `${events.length} transfer${events.length === 1 ? "" : "s"} · ${fmt(Math.round(events.reduce((s, e) => s + e.amount, 0)))} $${t.symbol} moved`;
    drawCandles(candles);
  } catch {
    if (seq === chartSeq && status()) status().textContent = "RPC unavailable — chart could not load";
    if (seq === chartSeq) drawCandles([]);
  }
}
function toCandles(events) {
  events = (events || []).filter((e) => e && Number.isFinite(e.time) && Number.isFinite(e.amount) && e.amount > 0)
    .sort((a, b) => a.time - b.time);
  if (!events.length) return [];
  const t0 = events[0].time, t1 = events[events.length - 1].time;
  const buckets = Math.min(24, Math.max(1, events.length));
  const span = Math.max(1, t1 - t0 + 1), width = span / buckets;
  const groups = new Map();
  for (const e of events) {
    const idx = Math.min(buckets - 1, Math.floor((e.time - t0) / width));
    if (!groups.has(idx)) groups.set(idx, []);
    groups.get(idx).push(e.amount);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([idx, amounts]) => ({
    time: t0 + idx * width,
    open: amounts[0], close: amounts[amounts.length - 1],
    high: Math.max(...amounts), low: Math.min(...amounts),
    volume: amounts.reduce((s, a) => s + a, 0),
  }));
}
function drawCandles(candles, fmtFn = (v) => fmt(Math.round(v))) {
  const canvas = $("activityChart");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 440, H = 180;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  ctx.font = "11px system-ui, sans-serif";
  if (!candles.length) {
    ctx.fillStyle = "#9a9ab0"; ctx.textAlign = "center";
    ctx.fillText("No transfer activity to chart yet.", W / 2, H / 2 - 8);
    ctx.fillText("Candles appear after real on-chain transfers.", W / 2, H / 2 + 12);
    return;
  }
  const padL = 8, padR = 52, padT = 14, padB = 22;
  const max = Math.max(...candles.map((c) => c.high)) * 1.1 || 1;
  const y = (v) => padT + (1 - v / max) * (H - padT - padB);
  ctx.strokeStyle = "rgba(255,255,255,.08)"; ctx.fillStyle = "#9a9ab0"; ctx.textAlign = "left";
  for (let i = 0; i <= 3; i++) {
    const v = (max / 1.1) * (i / 3), yy = y(v);
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
    ctx.fillText(fmtFn(v), W - padR + 6, yy + 4);
  }
  const slot = (W - padL - padR) / candles.length;
  const bodyW = Math.max(3, Math.min(18, slot * 0.6));
  candles.forEach((c, i) => {
    const x = padL + slot * i + slot / 2;
    const up = c.close >= c.open;
    ctx.strokeStyle = ctx.fillStyle = up ? "#22ff9a" : "#ff3ca6";
    ctx.beginPath(); ctx.moveTo(x, y(c.high)); ctx.lineTo(x, y(c.low)); ctx.stroke();
    const top = y(Math.max(c.open, c.close)), bottom = y(Math.min(c.open, c.close));
    ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(2, bottom - top));
  });
  ctx.fillStyle = "#9a9ab0";
  const d = (ts) => new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  ctx.textAlign = "left"; ctx.fillText(d(candles[0].time), padL, H - 6);
  ctx.textAlign = "right"; ctx.fillText(d(candles[candles.length - 1].time), W - padR, H - 6);
}
$("tokenGrid").addEventListener("click", (e) => {
  const card = e.target.closest(".token-card");
  if (card) openModal(tokens.find((t) => t.mint === card.dataset.mint));
});
$("tokenGrid").addEventListener("keydown", (e) => {
  const card = e.target.closest(".token-card");
  if (card && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    openModal(tokens.find((t) => t.mint === card.dataset.mint));
  }
});
$("modalClose").addEventListener("click", closeModal);
$("modalBackdrop").addEventListener("click", (e) => { if (e.target === $("modalBackdrop")) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

/* ---------- network toggle: devnet (free trial) | mainnet (real SOL) ---------- */
function applyNetworkUI() {
  const n = net(), label = n.label, lower = label.toLowerCase();
  document.querySelectorAll(".net-btn").forEach((b) => {
    const active = b.dataset.network === networkKey;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  const tag = $("networkTag");
  tag.textContent = n.isMainnet ? "MAINNET · REAL SOL" : "DEVNET · LIVE";
  tag.classList.toggle("is-mainnet", n.isMainnet);
  $("heroBadge").textContent = `⚡ Solana Token-2022 · Live on ${lower}`;
  $("heroNetwork").textContent = `Solana ${lower}`;
  $("heroHint").innerHTML = n.isMainnet
    ? `You are on <strong>Mainnet</strong> — real SOL, permanent tokens. Set your wallet (Phantom/Solflare) to Mainnet too. No real SOL yet? Switch to <strong>Devnet</strong> above and try everything free first.`
    : `No real SOL? Try everything free on <strong>Devnet</strong> first — devnet tokens have no real-world value. Need devnet SOL? <a href="https://faucet.solana.com" target="_blank" rel="noopener" style="color:var(--accent);font-weight:800">Get it from the faucet ↗</a> Ready for real? Switch to <strong>Mainnet</strong> above.`;
  $("tokensTitle").textContent = `Token Explorer — ${lower}`;
  if ($("tokensLiveTag")) $("tokensLiveTag").textContent = n.isMainnet
    ? "Local listing · mainnet market after Colosseum"
    : "Global listing · read from on-chain pools";
  if ($("statPoolsLabel")) $("statPoolsLabel").textContent = `live pools (${lower})`;
  if ($("setProgramLabel")) $("setProgramLabel").textContent = n.isMainnet
    ? "Market program (devnet only — mainnet after Colosseum)" : "Market program (devnet)";
  $("tokensHint").innerHTML = n.isMainnet
    ? `<strong>Global listing is on-chain:</strong> on devnet every token with a RoyaltyMint pool is public to all visitors, read via the RoyaltyMint Node.js API from the market program. The market program is not on mainnet yet, so mainnet tokens below are <em>this browser only</em> (LOCAL) until the mainnet market ships after Colosseum. Supply and fee are read live from mainnet RPC.`
    : `<strong>Global listing via RoyaltyMint API + on-chain pools:</strong> every token with a RoyaltyMint pool is read live from the market program on-chain (<code>getProgramAccounts</code>) — visible to <em>every</em> visitor, any browser. LOCAL tokens were created in this browser and have no pool yet: <strong>creating a pool = publishing globally</strong>.`;
  $("createTag").textContent = `Real ${lower} transaction`;
  $("createBtn").textContent = `Create token on ${lower}`;
  $("createStatus").textContent = n.isMainnet
    ? "Your wallet signs one mainnet transaction: mint + metadata + full supply to your wallet. Costs about 0.02–0.05 real SOL for rent + fees."
    : "Your wallet signs one transaction: mint + metadata + full supply to your wallet. Costs a small amount of devnet SOL for rent + fees.";
  $("pNetwork").textContent = `Solana ${label.toUpperCase()}`;
  $("mainnetWarning").hidden = !n.isMainnet;
  $("mainnetConfirm").checked = false;
  $("createResult").hidden = true;
  closeModal();
}

function switchNetwork(key) {
  if (!NETWORKS[key] || key === networkKey) return;
  networkKey = key;
  connection = makeConnection(net().rpc);
  globalTokens = []; globalSource = null; royaltyScan = []; globalLoading = true;
  try { rebuildTokens(); applyNetworkUI(); renderGrid(); } catch (e) { console.error("network switch render", e); }
  loadGlobalTokens().catch(() => { globalLoading = false; try { renderGrid(); } catch {} });
  refreshBalance();
  refreshDashboard?.();
  toast(net().isMainnet
    ? "Mainnet selected — real SOL. Set your wallet network to Mainnet too. ⚠️"
    : "Devnet selected — free trial, no real SOL. Set your wallet network to Devnet too.", 6000);
}
document.querySelectorAll(".net-btn").forEach((b) =>
  b.addEventListener("click", () => switchNetwork(b.dataset.network)));

/* ---------- create form + preview ---------- */
let imageDataUrl = "";
function readDecimals() {
  const raw = $("fDecimals")?.value ?? "6";
  const v = Number(raw);
  const err = $("decimalsError");
  const valid = raw !== "" && Number.isInteger(v) && v >= 0 && v <= 9;
  if (err) {
    err.hidden = valid;
    err.textContent = valid ? "" : `Decimals must be a whole number between 0 and 9 — "${raw}" is not valid. Most creator tokens use 6.`;
  }
  $("fDecimals")?.setAttribute("aria-invalid", String(!valid));
  return valid ? v : null;
}
function updatePreview() {
  const fee = Number($("fFee").value);
  $("feeValue").textContent = fee.toFixed(1) + "%";
  $("pName").textContent = $("fName").value.trim() || "Your Token";
  $("pSymbol").textContent = "$" + (($("fSymbol").value.trim() || "SYMBOL").toUpperCase());
  $("pDesc").textContent = $("fDesc").value.trim() || "Your community description will appear here.";
  $("pFee").textContent = fee.toFixed(1) + "% per transfer";
  $("pSupply").textContent = fmt(Math.max(0, Number($("fSupply").value) || 0));
  const amt = Math.max(0, Number($("simAmount").value) || 0);
  const cut = (amt * fee) / 100;
  const econ = $("econSummary");
  const dec = readDecimals();
  if (econ) econ.textContent = dec == null
    ? "Fix decimals first: whole number 0–9 (most creator tokens use 6)."
    : `${fmt(Math.max(0, Number($("fSupply").value) || 0))} tokens, ${dec} decimals, full supply to your wallet in the same transaction.`;
  const auth = $("pAuthorities");
  if (auth) auth.textContent = `Mint: ${$("revokeMint")?.checked ? "revoked at creation (fixed supply)" : "your wallet"} · Update: ${$("revokeUpdate")?.checked ? "revoked at creation (immutable)" : "your wallet"} · Freeze: none`;
  updateReview?.();
  $("simResult").innerHTML =
    `Receiver gets <strong>${fmt(Math.round(amt - cut))}</strong> · You earn <strong>${fmt(Math.round(cut))}</strong> automatically.`;
}
["fName", "fSymbol", "fDesc", "fFee", "fSupply", "simAmount", "fDecimals", "fTags", "fWebsite", "fTwitter", "fDiscord", "fTelegram", "revokeMint", "revokeUpdate"].forEach((id) =>
  $(id).addEventListener("input", updatePreview));
$("fImage").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { imageDataUrl = reader.result; $("pImage").src = imageDataUrl; };
  reader.readAsDataURL(file);
});
/* UI init first, data last, each step guarded: an RPC failure (or any
   render hiccup) must never prevent the listeners below from attaching. */
try { updatePreview(); } catch (e) { console.error("preview init", e); }
try { rebuildTokens(); applyNetworkUI(); renderGrid(); } catch (e) { console.error("listing init", e); }
loadGlobalTokens().catch((e) => { globalLoading = false; try { renderGrid(); } catch {} toast(friendlyError(e), 6000); });

/* ---------- create token: real transaction on the selected network ---------- */
async function pollConfirm(signature, lastValidBlockHeight, conn = connection) {
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    const { value } = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const s = value[0];
    if (s?.err) throw new Error("Transaction failed on-chain: " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return s;
    if (lastValidBlockHeight != null && !s) {
      const h = await conn.getBlockHeight("confirmed");
      if (h > lastValidBlockHeight) throw new Error("Transaction expired — please try again.");
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Timed out waiting for confirmation — check Explorer before retrying.");
}

$("createForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const status = $("createStatus");
  const btn = $("createBtn");
  const name = $("fName").value.trim();
  const symbol = $("fSymbol").value.trim().toUpperCase();
  const desc = $("fDesc").value.trim();
  const uri = $("fUri").value.trim();
  const feePct = Number($("fFee").value);
  const supply = Math.floor(Number($("fSupply").value) || 0);
  const decimals = readDecimals();
  if (decimals == null) {
    status.textContent = "Decimals must be a whole number between 0 and 9. Fix it in step 2 (Token Economics) — most creator tokens use 6.";
    toast("Decimals must be a whole number 0–9.", 6000);
    setWizardStep(2); $("fDecimals")?.focus();
    return;
  }
  const socials = [["website", $("fWebsite")?.value.trim()], ["twitter", $("fTwitter")?.value.trim()],
    ["discord", $("fDiscord")?.value.trim()], ["telegram", $("fTelegram")?.value.trim()],
    ["tags", $("fTags")?.value.trim()]].filter(([, v]) => v);
  for (const [k, v] of socials) if (k !== "tags" && !/^https:\/\//.test(v)) { toast(`${k} link must start with https://`); return; }
  const revokeMint = !!$("revokeMint")?.checked, revokeUpdate = !!$("revokeUpdate")?.checked;
  if (!name || !symbol || supply < 1) { toast("Fill name, symbol and supply first."); return; }

  // Capture the network for the whole flow; toggle is locked while signing.
  const n = net(), conn = connection, lower = n.label.toLowerCase();
  if (n.isMainnet && !$("mainnetConfirm").checked) {
    status.textContent = "⚠️ Mainnet confirmation required: tick the box above to confirm you understand this spends real SOL (≈0.02–0.05) and the token is permanent.";
    toast("Tick the mainnet confirmation box first ⚠️", 6000);
    $("mainnetWarning").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  if (!wallet) {
    status.textContent = "Connect your wallet first — opening wallet…";
    if (!(await connectWallet())) { status.textContent = "Wallet not connected. Install Phantom/Solflare, connect, then create."; return; }
  }

  if (networkKey !== n.key) {
    status.textContent = "Network changed while connecting — check the selected network and try again.";
    return;
  }

  btn.disabled = true;
  document.querySelectorAll(".net-btn").forEach((b) => (b.disabled = true));
  $("createResult").hidden = true;
  try {
    const payer = wallet.publicKey;
    const balance = await conn.getBalance(payer).catch(() => null);
    if (balance != null && balance < 0.02 * LAMPORTS_PER_SOL) {
      status.innerHTML = n.isMainnet
        ? `Mainnet balance too low (${(balance / LAMPORTS_PER_SOL).toFixed(3)} SOL). Creating a token needs about 0.02–0.05 real SOL in ${short(payer.toBase58())}. Top up your wallet, or switch to Devnet above to try free.`
        : `Devnet balance too low (${(balance / LAMPORTS_PER_SOL).toFixed(3)} SOL). ` +
          `Get free devnet SOL at <a href="https://faucet.solana.com" target="_blank" rel="noopener" style="color:var(--accent);font-weight:800">faucet.solana.com ↗</a> for ${short(payer.toBase58())}, then retry.`;
      return;
    }

    status.textContent = "Building transaction…";
    const mintKeypair = Keypair.generate();
    const mint = mintKeypair.publicKey;
    const feeBasisPoints = Math.round(feePct * 100);
    const maxFee = BigInt(Math.max(1, Math.round(supply * 0.01))) * 10n ** BigInt(decimals); // cap 1% of supply per transfer
    const extraMeta = [...(desc ? [["description", desc]] : []), ...socials];
    const metadata = {
      updateAuthority: payer, mint, name, symbol, uri,
      additionalMetadata: extraMeta,
    };
    const mintLen = getMintLen([ExtensionType.TransferFeeConfig, ExtensionType.MetadataPointer]);
    const metadataLen = TYPE_SIZE + LENGTH_SIZE + packMetadata(metadata).length;
    const lamports = await conn.getMinimumBalanceForRentExemption(mintLen + metadataLen);
    const ata = getAssociatedTokenAddressSync(mint, payer, false, TOKEN_2022_PROGRAM_ID);

    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: payer, newAccountPubkey: mint,
        space: mintLen, lamports, programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeTransferFeeConfigInstruction(mint, payer, payer, feeBasisPoints, maxFee, TOKEN_2022_PROGRAM_ID),
      createInitializeMetadataPointerInstruction(mint, payer, mint, TOKEN_2022_PROGRAM_ID),
      createInitializeMintInstruction(mint, decimals, payer, null, TOKEN_2022_PROGRAM_ID),
      createInitializeMetadataInstruction({
        programId: TOKEN_2022_PROGRAM_ID, metadata: mint,
        updateAuthority: payer, mint, mintAuthority: payer, name, symbol, uri,
      }),
      ...extraMeta.map(([field, value]) => createUpdateFieldInstruction({
        programId: TOKEN_2022_PROGRAM_ID, metadata: mint,
        updateAuthority: payer, field, value,
      })),
      createAssociatedTokenAccountInstruction(payer, ata, payer, mint, TOKEN_2022_PROGRAM_ID),
      createMintToInstruction(mint, ata, payer, BigInt(supply) * 10n ** BigInt(decimals), [], TOKEN_2022_PROGRAM_ID),
      // Authorities revoked in the SAME transaction, after minting supply.
      ...(revokeMint ? [createSetAuthorityInstruction(mint, payer, AuthorityType.MintTokens, null, [], TOKEN_2022_PROGRAM_ID)] : []),
      ...(revokeUpdate ? [createUpdateAuthorityInstruction({
        programId: TOKEN_2022_PROGRAM_ID, metadata: mint,
        oldAuthority: payer, newAuthority: null,
      })] : []),
    );

    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = payer;
    tx.partialSign(mintKeypair);

    status.textContent = n.isMainnet
      ? "Approve in your wallet — this spends real SOL on mainnet…"
      : "Approve the transaction in your wallet…";
    const signed = await wallet.provider.signTransaction(tx);
    status.textContent = `Sending to ${lower}…`;
    const signature = await conn.sendRawTransaction(signed.serialize(), { skipPreflight: false });
    status.textContent = `Confirming on ${lower}…`;
    await pollConfirm(signature, lastValidBlockHeight, conn);

    const created = {
      mint: mint.toBase58(), name, symbol, desc, image: imageDataUrl,
      creator: payer.toBase58(), createdAt: Date.now(),
      fee: feePct, supply, decimals, socials: Object.fromEntries(socials),
      mintRevoked: revokeMint, updateRevoked: revokeUpdate,
    };
    saveLocalToken(created, n.lsKey);
    rebuildTokens();
    renderGrid();
    refreshBalance();
    $("mainnetConfirm").checked = false;

    status.textContent = `Token created on ${lower} 🎉`;
    const res = $("createResult");
    res.hidden = false;
    res.innerHTML = `
      <div class="mint-box" style="margin-top:1rem">
        <span>$${esc(symbol)} mint (${lower})</span>
        <code>${esc(created.mint)}</code>
      </div>
      <div class="proof-links">
        <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://explorer.solana.com/address/${esc(created.mint)}${n.explorerSuffix}">Mint on Explorer ↗</a>
        <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://explorer.solana.com/tx/${esc(signature)}${n.explorerSuffix}">Transaction ↗</a>
      </div>`;
    res.innerHTML += n.isMainnet
      ? `<p class="hint" style="margin-top:.8rem">This mainnet token is on-chain and permanent, but its listing here is <strong>local to this browser</strong>: the RoyaltyMint market program is not deployed to mainnet yet (roadmap step 9, after Colosseum). On devnet, opening a pool publishes a token globally today.</p>`
      : `<div class="mint-box" style="margin-top:1rem"><span>Go public</span><p class="hint" style="margin:.4rem 0">Right now $${esc(symbol)} is <strong>local to this browser</strong>. <strong>Creating its pool publishes it globally</strong> — every visitor will see it in the Explorer via the RoyaltyMint API.</p><button class="btn btn-primary btn-block" id="publishPoolBtn">Create pool &amp; go public</button></div>`;
    $("publishPoolBtn")?.addEventListener("click", () => {
      const t = tokens.find((x) => x.mint === created.mint) || created;
      openModal(t);
    });
    toast(`$${symbol} is live on ${lower}`);
    if (!n.isMainnet) document.getElementById("create").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    const msg = String(err?.message || err);
    status.textContent = /reject|denied|cancel/i.test(msg)
      ? "Signature rejected in wallet — nothing was created, no SOL spent."
      : friendlyError(err);
    toast("Create failed — see message under the form.", 6000);
  } finally {
    btn.disabled = false;
    document.querySelectorAll(".net-btn").forEach((b) => (b.disabled = false));
  }
});

/* ---------- copy genesis mint ---------- */
$("copyMint").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("mintAddress").textContent.trim());
    toast("Devnet mint address copied ✅");
  } catch {
    toast("Copy failed — select the address manually");
  }
});

/* ---------- RoyaltyMint Market: bonding-curve pool (devnet program) ---------- */
const marketProgram = () => new PublicKey(MARKET_PROGRAM_ID);
function seedBytes(str) { return new TextEncoder().encode(str); }
function poolPdasSafe(mintStr) {
  const mint = new PublicKey(mintStr);
  const [pool] = PublicKey.findProgramAddressSync([seedBytes("pool"), mint.toBytes()], marketProgram());
  const [vault] = PublicKey.findProgramAddressSync([seedBytes("vault"), mint.toBytes()], marketProgram());
  return { mint, pool, vault };
}
function u64le(n) {
  const b = new Uint8Array(8); let v = BigInt(n);
  for (let i = 0; i < 8; i++) { b[i] = Number(v & 255n); v >>= 8n; }
  return b;
}
function readU64le(data, off) {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[off + i]);
  return v;
}
function parsePoolState(data, poolPk) {
  const d = data;
  if (!d || d.length < 128) return null;
  if (new TextDecoder().decode(d.slice(0, 8)) !== "RMPOOL01") return null;
  const mint = new PublicKey(d.slice(8, 40)).toBase58();
  const creator = new PublicKey(d.slice(40, 72)).toBase58();
  const solReserve = Number(readU64le(d, 72)) / LAMPORTS_PER_SOL;
  const decimals = d[96];
  const tokenReserve = Number(readU64le(d, 80)) / 10 ** decimals;
  const virtualSol = Number(readU64le(d, 88)) / LAMPORTS_PER_SOL;
  const price = tokenReserve > 0 ? (virtualSol + solReserve) / tokenReserve : 0;
  const { vault } = poolPdasSafe(mint);
  return { mint, creator, pool: poolPk.toBase58(), vault: vault.toBase58(),
    solReserve, tokenReserve, virtualSol, decimals, price };
}
async function fetchPool(mintStr, conn = connection) {
  const { pool } = poolPdasSafe(mintStr);
  const info = await rpcRetry(() => conn.getAccountInfo(pool));
  if (!info) return null;
  return parsePoolState(info.data, pool);
}
/* GLOBAL listing discovery: all pool accounts owned by the market program.
   Primary: getProgramAccounts (works on public devnet RPC, verified).
   Fallback if an RPC refuses it: scan the program's recent signatures and
   parse RM_POOL_INIT logs, then read each pool. Honest bound: the fallback
   only sees the most recent 100 program transactions. */
async function fetchGlobalPools(conn = connection) {
  if (net().isMainnet) return { pools: [], source: null }; // program not on mainnet yet
  try {
    const accounts = await rpcRetry(() => conn.getProgramAccounts(marketProgram(), {
      filters: [{ dataSize: 128 }],
    }));
    const pools = accounts
      .map(({ pubkey, account }) => parsePoolState(account.data, pubkey))
      .filter(Boolean);
    return { pools, source: "getProgramAccounts" };
  } catch { /* RPC refused — fall through to program history */ }
  const sigs = await rpcRetry(() => conn.getSignaturesForAddress(marketProgram(), { limit: 100 }));
  const ok = sigs.filter((x) => !x.err);
  const txs = await mapLimit(ok, 4, (x) =>
    rpcRetry(() => conn.getTransaction(x.signature, { maxSupportedTransactionVersion: 0 })).catch(() => null));
  const mints = new Set();
  for (const tx of txs)
    for (const line of tx?.meta?.logMessages || []) {
      const m = line.match(/RM_POOL_INIT mint=(\S+)/);
      if (m) mints.add(m[1]);
    }
  const pools = (await mapLimit([...mints], 3, (m) => fetchPool(m, conn).catch(() => null)))
    .filter(Boolean);
  return { pools, source: "program-history" };
}

async function fetchGlobalPoolsViaApi(key) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(`/api/tokens?network=${key}`, { signal: ctrl.signal, headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`API ${r.status}`);
    const j = await r.json();
    const list = j.tokens || j.data || [];
    if (!Array.isArray(list)) throw new Error("API shape");
    return { source: "royaltymint-api", pools: list.map((t) => ({
      mint: t.mint, creator: t.creator || t.pool?.creator || null,
      price: t.priceSol ?? t.price ?? t.pool?.price ?? null,
      solReserve: t.liquiditySol ?? t.pool?.solReserve ?? null,
      tokenReserve: t.pool?.tokenReserve ?? null,
      name: t.name || null, symbol: t.symbol || null,
      feeBps: t.feeBps ?? t.fee?.bps ?? null, supply: t.supply ?? null,
    })).filter((p) => p.mint) };
  } finally { clearTimeout(timer); }
}
async function loadGlobalTokens() {
  const seq = ++globalSeq, conn = connection, key = networkKey;
  if (NETWORKS[key].isMainnet) {
    globalTokens = []; globalSource = null; globalLoading = false;
    rebuildTokens(); renderGrid(); enrichAndRender();
    return;
  }
  // Render last-known global listing instantly, then refresh in background.
  const cached = cachePeek(`global-pools:${key}`);
  if (cached?.data?.pools?.length && !globalTokens.length) {
    globalTokens = cached.data.pools.map((pool) => ({
      mint: pool.mint, name: null, symbol: null, desc: "", image: "",
      creator: pool.creator, createdAt: 0, fee: null, supply: null,
      // Last-known volume too, so hero volume renders from cache with
      // the counts instead of flashing 0.000 until trades re-read.
      volume: cachePeek(`token:${key}:${pool.mint}`)?.data?.volume ?? null,
      global: true, pool, price: pool.price,
    }));
    globalSource = cached.data.source;
    rebuildTokens(); renderGrid();
  }
  globalLoading = true; renderGrid();
  try {
    const { pools, source } = await cachedRpc(`global-pools:${key}`, 60_000,
      async () => { try { return await fetchGlobalPoolsViaApi(key); } catch { return fetchGlobalPools(conn); } },
      "Loading global tokens…");
    if (seq !== globalSeq || key !== networkKey) return;
    globalSource = source;
    if (pools.length || !globalTokens.length) {
      globalTokens = pools.map((pool) => ({
        mint: pool.mint, name: pool.name || null, symbol: pool.symbol || null, desc: "", image: "",
        creator: pool.creator, createdAt: 0, fee: pool.feeBps != null ? pool.feeBps / 100 : null, supply: pool.supply ?? null,
        global: true, pool, price: pool.price,
      }));
    } // empty refresh while we had data = RPC hiccup; keep showing old listing
  } catch (e) {
    if (seq !== globalSeq || key !== networkKey) return;
    // Keep previous globalTokens — never blank the Explorer on a 429.
    if (!globalTokens.length) toast(friendlyError(e), 6000);
  } finally {
    if (seq === globalSeq && key === networkKey) globalLoading = false;
  }
  if (seq !== globalSeq || key !== networkKey) return;
  rebuildTokens();
  renderGrid();
  enrichAndRender();
}
async function fetchTrades(mintStr, conn = connection, limit = 50) {
  const key = networkKey;
  return cachedRpc(`trades:${key}:${mintStr}:${limit}`, 60_000, async () => {
    const { pool } = poolPdasSafe(mintStr);
    const sigs = await conn.getSignaturesForAddress(pool, { limit });
    const ok = sigs.filter((x) => !x.err && x.blockTime);
    const txs = await mapLimit(ok, 4, (x) =>
      rpcRetry(() => conn.getTransaction(x.signature, { maxSupportedTransactionVersion: 0 })).catch(() => null));
    const trades = [];
    txs.forEach((tx, i) => {
      if (!tx || !ok[i]?.blockTime) return;
      for (const line of tx?.meta?.logMessages || []) {
        const m = line.match(/RM_TRADE side=(buy|sell) mint=\S+ sol=(\d+) tokens=(\d+) price_e6=(\d+)/);
        if (m) trades.push({
          side: m[1], sol: Number(m[2]) / LAMPORTS_PER_SOL,
          tokens: Number(m[3]), price: Number(m[4]) / 1e6 / LAMPORTS_PER_SOL,
          time: ok[i].blockTime, signature: ok[i].signature,
        });
      }
    });
    return trades.filter((x) => Number.isFinite(x.time) && x.price > 0).sort((a, b) => a.time - b.time);
  }, "Loading trade history…");
}

async function loadMarket(t) {
  const box = $("tradeBox"); if (!box) return;
  if (net().isMainnet) {
    box.innerHTML = `<p class="hint">⚠️ Mainnet trading is not open yet — the RoyaltyMint Market program is live on <strong>devnet</strong> first. It will be deployed to mainnet only after devnet trading is proven and the founder decides. Switch to Devnet above to trade now.</p>`;
    if ($("chartStatus")) $("chartStatus").textContent = "No mainnet pool yet";
    drawCandles([]);
    return;
  }
  try {
    const pool = await fetchPool(t.mint);
    t.pool = pool; t.price = pool?.price ?? null;
    if (!pool) {
      box.innerHTML = `
        <strong>No liquidity pool yet for $${esc(t.symbol)} — local only</strong>
        <p class="hint" style="margin:.5rem 0"><strong>Creating the pool publishes this token globally</strong>: the pool account lives on-chain under the RoyaltyMint program, so every visitor sees $${esc(t.symbol)} in the Explorer — any browser, via the RoyaltyMint API. Deposit tokens + a little devnet SOL; price starts on the curve and moves with every real trade. Creator transfer fee still applies to every trade.</p>
        <div class="trade-row"><input id="poolTokens" type="number" placeholder="Tokens to deposit" min="1"><input id="poolSol" type="number" placeholder="SOL (e.g. 0.1)" min="0" step="0.01"></div>
        <button class="btn btn-primary btn-block" id="createPoolBtn" style="margin-top:.7rem">Create pool &amp; go public</button>
        <p class="hint center" id="tradeStatus"></p>`;
      $("createPoolBtn").addEventListener("click", () => createPool(t));
      if ($("chartStatus")) $("chartStatus").textContent = "No pool — no price yet";
      if ($("chartHint")) $("chartHint").textContent = "Create the pool below; price candles appear after real trades. Nothing is invented here.";
      drawCandles([]);
      return;
    }
    const mcap = t.supply ? pool.price * t.supply : null;
    box.innerHTML = `
      <div class="price-line"><span>Price</span><strong>${fmtPrice(pool.price)} SOL</strong>
      <span>Market cap</span><strong>${mcap == null ? "loading…" : mcap.toFixed(4) + " SOL"}</strong></div>
      <div class="price-line"><span>Pool SOL</span><strong>${pool.solReserve.toFixed(4)}</strong>
      <span>Pool tokens</span><strong>${fmt(Math.round(pool.tokenReserve))}</strong></div>
      <div class="trade-tabs">
        <button class="trade-tab is-buy" id="tabBuy">Buy</button>
        <button class="trade-tab" id="tabSell">Sell</button>
      </div>
      <div class="trade-row">
        <input id="tradeAmount" type="number" min="0" step="any" placeholder="SOL amount">
        <button class="btn btn-primary" id="tradeBtn">Buy $${esc(t.symbol)}</button>
      </div>
      <p class="hint" id="tradeQuote">Quote reads the on-chain curve. Creator fee ${t.fee == null ? "" : t.fee.toFixed(1) + "%"} is withheld by Token-2022 on every trade.</p>
      <p class="hint center" id="tradeStatus"></p>`;
    const setSide = (side) => {
      tradeSide = side;
      $("tabBuy").className = "trade-tab" + (side === "buy" ? " is-buy" : "");
      $("tabSell").className = "trade-tab" + (side === "sell" ? " is-sell" : "");
      $("tradeAmount").placeholder = side === "buy" ? "SOL amount" : `$${t.symbol} amount`;
      $("tradeBtn").textContent = (side === "buy" ? "Buy $" : "Sell $") + t.symbol;
      updateQuote(t, pool);
    };
    $("tabBuy").addEventListener("click", () => setSide("buy"));
    $("tabSell").addEventListener("click", () => setSide("sell"));
    $("tradeAmount").addEventListener("input", () => updateQuote(t, pool));
    $("tradeBtn").addEventListener("click", () => executeTrade(t));
    // Price candles from real trades.
    const trades = await fetchTrades(t.mint);
    if ($("chartStatus")) $("chartStatus").textContent = trades.length
      ? `${trades.length} real trade${trades.length === 1 ? "" : "s"} · last ${fmtPrice(trades[trades.length - 1].price)} SOL`
      : "Pool live — no trades yet, be the first";
    drawCandles(toCandles(trades.map((x) => ({ time: x.time, amount: x.price }))), fmtPrice);
  } catch (e) {
    box.innerHTML = `<p class="hint">${esc(friendlyError(e))}</p>
      <button class="btn btn-primary btn-block" id="marketRetryBtn" style="margin-top:.7rem">Retry loading market</button>`;
    if ($("chartStatus")) $("chartStatus").textContent = "RPC busy — retry in a few seconds";
    drawCandles(t.trades?.length ? toCandles(t.trades.map((x) => ({ time: x.time, amount: x.price }))) : [], fmtPrice);
    $("marketRetryBtn")?.addEventListener("click", () => {
      box.innerHTML = `<p class="hint">${loadingHTML("Retrying market load…")}</p>`;
      loadMarket(t);
    });
  }
}
function quoteBuy(pool, solIn) {
  const x = pool.virtualSol + pool.solReserve;
  return pool.tokenReserve * solIn / (x + solIn);
}
function quoteSell(pool, tokensIn) {
  const x = pool.virtualSol + pool.solReserve;
  return x * tokensIn / (pool.tokenReserve + tokensIn);
}
function updateQuote(t, pool) {
  const amt = Number($("tradeAmount")?.value) || 0;
  const q = $("tradeQuote"); if (!q) return;
  if (amt <= 0) { q.textContent = `Creator fee ${t.fee == null ? "" : t.fee.toFixed(1) + "%"} is withheld by Token-2022 on every trade.`; return; }
  q.innerHTML = tradeSide === "buy"
    ? `You receive ≈ <strong>${fmt(Math.round(quoteBuy(pool, amt)))}</strong> $${esc(t.symbol)} before the creator fee is withheld.`
    : `You receive ≈ <strong>${quoteSell(pool, amt).toFixed(6)} SOL</strong> (curve prices the amount that arrives after the creator fee).`;
}
async function ensureWallet() {
  if (wallet) return wallet;
  return connectWallet();
}
async function signAndSend(tx, statusEl) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = wallet.publicKey;
  if (statusEl) statusEl.textContent = "Approve in your wallet…";
  const signed = await wallet.provider.signTransaction(tx);
  const sig = await connection.sendRawTransaction(signed.serialize());
  if (statusEl) statusEl.textContent = "Confirming on devnet…";
  await pollConfirm(sig, lastValidBlockHeight, connection);
  return sig;
}
async function createPool(t) {
  const status = $("tradeStatus");
  try {
    if (!(await ensureWallet())) return;
    const tokens = Number($("poolTokens").value) || 0;
    const sol = Number($("poolSol").value) || 0;
    if (tokens < 1) { status.textContent = "Enter how many tokens to deposit."; return; }
    const dec = t.decimals ?? DECIMALS;
    const { mint, pool, vault } = poolPdasSafe(t.mint);
    const ata = getAssociatedTokenAddressSync(mint, wallet.publicKey, false, TOKEN_2022_PROGRAM_ID);
    const data = new Uint8Array(25); data[0] = 0;
    data.set(u64le(BigInt(Math.round(tokens * 10 ** dec))), 1);
    data.set(u64le(BigInt(Math.round(sol * LAMPORTS_PER_SOL))), 9);
    data.set(u64le(BigInt(Math.round(0.5 * LAMPORTS_PER_SOL))), 17);
    const tx = new Transaction().add(new TransactionInstruction({
      programId: marketProgram(),
      keys: [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: pool, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: true },
        { pubkey: ata, isSigner: false, isWritable: true },
        { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data,
    }));
    const sig = await signAndSend(tx, status);
    status.innerHTML = `Pool created 🎉 <a target="_blank" rel="noopener" href="${explorerTx(sig)}" style="color:var(--accent);font-weight:800">Transaction ↗</a>`;
    toast("Pool live — token is now GLOBAL, trading open");
    t.global = true;
    await loadGlobalTokens();
    await loadMarket(t); refreshBalance();
  } catch (e) {
    status.textContent = friendlyError(e);
  }
}
async function executeTrade(t) {
  const status = $("tradeStatus");
  try {
    if (!(await ensureWallet())) return;
    const amt = Number($("tradeAmount").value) || 0;
    if (amt <= 0) { status.textContent = "Enter an amount first."; return; }
    const pool = await fetchPool(t.mint);
    if (!pool) { status.textContent = "Pool not found — refresh."; return; }
    const dec = pool.decimals;
    const { mint, pool: poolPk, vault } = poolPdasSafe(t.mint);
    const ata = getAssociatedTokenAddressSync(mint, wallet.publicKey, false, TOKEN_2022_PROGRAM_ID);
    const tx = new Transaction();
    const ataInfo = await connection.getAccountInfo(ata);
    if (!ataInfo) tx.add(createAssociatedTokenAccountInstruction(wallet.publicKey, ata, wallet.publicKey, mint, TOKEN_2022_PROGRAM_ID));
    const data = new Uint8Array(17);
    if (tradeSide === "buy") {
      const expected = quoteBuy(pool, amt);
      data[0] = 1;
      data.set(u64le(BigInt(Math.round(amt * LAMPORTS_PER_SOL))), 1);
      data.set(u64le(BigInt(Math.floor(expected * 0.95 * 10 ** dec))), 9); // 5% slippage guard
      tx.add(new TransactionInstruction({
        programId: marketProgram(),
        keys: [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: poolPk, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: true },
          { pubkey: ata, isSigner: false, isWritable: true },
          { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ], data,
      }));
    } else {
      const expectedSol = quoteSell(pool, amt);
      data[0] = 2;
      data.set(u64le(BigInt(Math.round(amt * 10 ** dec))), 1);
      data.set(u64le(BigInt(Math.floor(expectedSol * 0.95 * LAMPORTS_PER_SOL))), 9);
      tx.add(new TransactionInstruction({
        programId: marketProgram(),
        keys: [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: mint, isSigner: false, isWritable: false },
          { pubkey: poolPk, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: true },
          { pubkey: ata, isSigner: false, isWritable: true },
          { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
        ], data,
      }));
    }
    const sig = await signAndSend(tx, status);
    status.innerHTML = `${tradeSide === "buy" ? "Bought" : "Sold"} 🎉 <a target="_blank" rel="noopener" href="${explorerTx(sig)}" style="color:var(--accent);font-weight:800">Transaction ↗</a>`;
    toast("Trade confirmed on devnet ✅");
    await loadMarket(t); refreshBalance();
  } catch (e) {
    const msg = String(e?.message || e);
    status.textContent = /reject|denied|cancel/i.test(msg)
      ? "Signature rejected — nothing traded." : friendlyError(e);
  }
}

/* ---------- Explore plugins (real RPC / wallet data only) ---------- */
async function rpcTokenInfo(mintStr) {
  const mintPk = parseMintInput(mintStr);
  const mint = mintPk.toBase58(), key = networkKey;
  return cachedRpc(`mint-info:${key}:${mint}`, 60_000, async () => {
    const infos = await connection.getMultipleAccountsInfo([mintPk]);
    if (!infos[0]) throw new Error("Mint account not found on " + NETWORKS[key].label + ". Check the address and network.");
    const probe = { mint, name: null, symbol: null, desc: "", image: "", global: false, genesis: mint === GENESIS_MINT };
    parseMintAccount(probe, mintPk, infos[0]);
    // Known/local/global listing names win over a missing metadata extension
    // (the genesis mint predates metadata — ).
    const known = tokens.find((t) => t.mint === mint);
    return {
      mint, name: known?.name || probe.name, symbol: known?.symbol || probe.symbol,
      decimals: probe.decimals, supply: probe.supply,
      creatorFeePct: probe.fee ?? 0,
    };
  }, "Reading mint from RPC…");
}
function pluginBusy(out, label) { out.innerHTML = loadingHTML(label); }
$("plugFeeBtn")?.addEventListener("click", async () => {
  const out = $("plugFeeOut"); pluginBusy(out, "Reading creator fee on-chain…");
  try {
    const t = await rpcTokenInfo($("plugFeeMint").value);
    const amt = Number($("plugFeeAmount").value) || 0;
    const fee = amt * t.creatorFeePct / 100;
    out.textContent = `$${t.symbol} (${t.name}) creator fee on-chain: ${t.creatorFeePct}%\nTransfer ${fmt(amt)} → receiver gets ${fmt(Math.round((amt - fee) * 100) / 100)}, creator earns ${fmt(Math.round(fee * 100) / 100)} automatically.`;
  } catch (e) { out.textContent = friendlyError(e); }
});
$("plugPortfolioBtn")?.addEventListener("click", async () => {
  const out = $("plugPortfolioOut");
  if (!(await ensureWallet())) { out.textContent = "Connect your wallet first — pick Phantom or Solflare in the dialog."; return; }
  try {
    pluginBusy(out, "Loading portfolio from RPC…");
    const res = await rpcRetry(() => connection.getParsedTokenAccountsByOwner(wallet.publicKey, { programId: TOKEN_2022_PROGRAM_ID }));
    const rows = res.value.map(({ account }) => {
      const i = account.data.parsed.info;
      return { mint: i.mint, amount: i.tokenAmount.uiAmount || 0 };
    }).filter((r) => r.amount > 0);
    const sol = await rpcRetry(() => connection.getBalance(wallet.publicKey)) / LAMPORTS_PER_SOL;
    out.textContent = `Wallet ${short(wallet.publicKey.toBase58())} · ${sol.toFixed(4)} SOL (${net().label})\n` +
      (rows.length ? rows.map((r) => `${short(r.mint)}  ${fmt(r.amount)}`).join("\n") : "No Token-2022 balances.");
  } catch (e) { out.textContent = friendlyError(e); }
});
$("plugExploreBtn")?.addEventListener("click", async () => {
  const out = $("plugExploreOut"); pluginBusy(out, "Exploring mint on-chain…");
  try {
    const t = await rpcTokenInfo($("plugExploreMint").value);
    const pool = net().isMainnet ? null : await fetchPool(t.mint).catch(() => null);
    out.textContent = `${t.name} ($${t.symbol})\nMint: ${t.mint}\nSupply: ${fmt(t.supply)} · Decimals: ${t.decimals}\nCreator fee: ${t.creatorFeePct}% per transfer\nPool price: ${pool ? fmtPrice(pool.price) + " SOL · mcap " + (pool.price * t.supply).toFixed(4) + " SOL" : "no pool yet"}`;
  } catch (e) { out.textContent = friendlyError(e); }
});
$("plugTradesBtn")?.addEventListener("click", async () => {
  const out = $("plugTradesOut"); pluginBusy(out, "Loading pool trades…");
  try {
    const mintPk = parseMintInput($("plugTradesMint").value);
    const trades = await fetchTrades(mintPk.toBase58());
    out.textContent = trades.length
      ? trades.slice(-20).reverse().map((x) =>
          `${new Date(x.time * 1000).toLocaleString()} ${x.side.toUpperCase()} ${x.sol.toFixed(4)} SOL @ ${fmtPrice(x.price)} SOL`).join("\n")
      : "No pool trades yet for this mint.";
  } catch (e) { out.textContent = friendlyError(e); }
});
$("plugHoldersBtn")?.addEventListener("click", async () => {
  const out = $("plugHoldersOut"); pluginBusy(out, "Loading top holders…");
  try {
    const mintPk = parseMintInput($("plugHoldersMint").value);
    const res = await cachedRpc(`holders:${networkKey}:${mintPk.toBase58()}`, 60_000,
      () => connection.getTokenLargestAccounts(mintPk), "Loading top holders…");
    out.textContent = res.value.filter((a) => a.uiAmount > 0)
      .map((a, i) => `#${i + 1} ${short(a.address.toBase58())}  ${fmt(a.uiAmount)}`).join("\n") || "No holders found.";
  } catch (e) { out.textContent = friendlyError(e); }
});
const PLUGINS_KEY = "royalty-mint:community-plugins:v1";
function renderCommunityPlugins() {
  const out = $("plugListOut"); if (!out) return;
  let list = [];
  try { list = JSON.parse(localStorage.getItem(PLUGINS_KEY)) || []; } catch { list = []; }
  out.innerHTML = list.length
    ? list.map((p, i) => `<div style="margin-bottom:.5rem"><a href="${esc(p.url)}" target="_blank" rel="noopener" style="color:var(--accent);font-weight:800">${esc(p.name)} ↗</a> — ${esc(p.description)} <button class="btn btn-small" data-plug-del="${i}">Remove</button></div>`).join("")
    : "No community plugins added in this browser yet.";
  out.querySelectorAll("[data-plug-del]").forEach((b) => b.addEventListener("click", () => {
    list.splice(Number(b.dataset.plugDel), 1);
    localStorage.setItem(PLUGINS_KEY, JSON.stringify(list));
    try { renderCommunityPlugins(); } catch (e) { console.error('plugins init', e); }
  }));
}
$("plugAddBtn")?.addEventListener("click", () => {
  const name = $("plugName").value.trim(), description = $("plugDesc").value.trim(), url = $("plugUrl").value.trim();
  if (!name || !/^https:\/\//.test(url)) { toast("Plugin needs a name and an https:// URL."); return; }
  let list = [];
  try { list = JSON.parse(localStorage.getItem(PLUGINS_KEY)) || []; } catch { list = []; }
  list.push({ name, description, url });
  localStorage.setItem(PLUGINS_KEY, JSON.stringify(list));
  $("plugName").value = $("plugDesc").value = $("plugUrl").value = "";
  renderCommunityPlugins();
  toast("Plugin saved in this browser 🧩");
});
renderCommunityPlugins();

/* ---------- AI Agent Connector ----------
   Architecture, honestly: no backend server. Read tools call Solana RPC.
   Write tools return UNSIGNED transactions (base64); the user's wallet
   signs. The agent never holds a private key. Prepare-actions require a
   locally generated agent key (only its SHA-256 hash is stored here). */
const AGENT_KEY_HASH = "royalty-mint:agent-key-hash:v1";
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function agentKeyStatus() {
  const el = $("agentKeyStatus"); if (!el) return;
  el.textContent = localStorage.getItem(AGENT_KEY_HASH)
    ? "Agent key: ACTIVE (hash stored in this browser). Give the key to your agent; prepare-actions require it. Revoke anytime — the old key stops working immediately."
    : "Agent key: not generated. Prepare-actions stay locked until you generate one. The key is stored only as a hash in this browser; revoke anytime.";
}
$("agentKeyBtn")?.addEventListener("click", async () => {
  const key = "rmk_" + [...crypto.getRandomValues(new Uint8Array(24))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  localStorage.setItem(AGENT_KEY_HASH, await sha256Hex(key));
  try { agentKeyStatus(); } catch (e) { console.error('agent init', e); }
  toast("Agent key generated — copy it now, shown once", 8000);
  const el = $("agentKeyStatus");
  el.innerHTML = `Your agent key (shown once, copy now): <code style="color:var(--accent);word-break:break-all">${esc(key)}</code><br>Only its hash is stored in this browser. Revoke anytime below.`;
});
$("agentKeyRevokeBtn")?.addEventListener("click", () => {
  localStorage.removeItem(AGENT_KEY_HASH);
  agentKeyStatus();
  toast("Agent key revoked — prepare-actions locked");
});
agentKeyStatus();
async function requireAgentKey(agentKey) {
  const stored = localStorage.getItem(AGENT_KEY_HASH);
  if (!stored) throw new Error("Agent key not generated. The user must generate one in the AI Agent Connector section first.");
  if (!agentKey || (await sha256Hex(agentKey)) !== stored)
    throw new Error("Invalid agent key. Prepare-actions are locked for this agent.");
}
function txToBase64(tx) {
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}
async function prepareTx(payerStr, instructions, extraSigners = []) {
  const payer = new PublicKey(payerStr);
  const tx = new Transaction().add(...instructions);
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer;
  if (extraSigners.length) tx.partialSign(...extraSigners);
  return {
    transactionBase64: txToBase64(tx), network: networkKey,
    note: "Unsigned transaction. Deserialize, sign with the user's wallet, then send. RoyaltyMint never holds private keys.",
  };
}
window.RoyaltyMintAgent = {
  manifest: "https://royalty-mint.vercel.app/agent-manifest.json",
  async get_token(mint) { return rpcTokenInfo(mint); },
  async list_tokens() {
    await loadGlobalTokens(); // global = on-chain pools, visible to everyone
    return tokens.map((t) => ({ mint: t.mint, name: t.name, symbol: t.symbol, fee: t.fee, supply: t.supply, price: t.price ?? null, global: !!t.global, local: !!t.local, network: networkKey }));
  },
  async get_pool_price(mint) {
    if (net().isMainnet) throw new Error("Mainnet market not deployed yet; switch the page to Devnet.");
    const pool = await fetchPool(mint);
    if (!pool) return { mint, pool: null, note: "No liquidity pool yet for this mint." };
    return { mint, ...pool };
  },
  async get_trade_history(mint) { return fetchTrades(mint); },
  async prepare_create_token({ name, symbol, description = "", uri = "", feePct = 1, supply = 1000000, payer, agentKey }) {
    await requireAgentKey(agentKey);
    if (!name || !symbol || !payer) throw new Error("name, symbol and payer are required.");
    const payerPk = new PublicKey(payer);
    const mintKp = Keypair.generate();
    const mint = mintKp.publicKey;
    const feeBasisPoints = Math.round(feePct * 100);
    const maxFee = BigInt(Math.max(1, Math.round(supply * 0.01))) * 10n ** BigInt(DECIMALS);
    const metadata = { updateAuthority: payerPk, mint, name, symbol, uri, additionalMetadata: description ? [["description", description]] : [] };
    const mintLen = getMintLen([ExtensionType.TransferFeeConfig, ExtensionType.MetadataPointer]);
    const metadataLen = TYPE_SIZE + LENGTH_SIZE + packMetadata(metadata).length;
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen + metadataLen);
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
    return { mint: mint.toBase58(), ...(await prepareTx(payer, ixs, [mintKp])) };
  },
  async prepare_buy({ mint, sol, payer, agentKey }) {
    await requireAgentKey(agentKey);
    if (net().isMainnet) throw new Error("Mainnet market not deployed yet; devnet only.");
    const pool = await fetchPool(mint);
    if (!pool) throw new Error("No liquidity pool for this mint yet.");
    const payerPk = new PublicKey(payer);
    const { mint: mintPk, pool: poolPk, vault } = poolPdasSafe(mint);
    const ata = getAssociatedTokenAddressSync(mintPk, payerPk, false, TOKEN_2022_PROGRAM_ID);
    const ixs = [];
    if (!(await connection.getAccountInfo(ata)))
      ixs.push(createAssociatedTokenAccountInstruction(payerPk, ata, payerPk, mintPk, TOKEN_2022_PROGRAM_ID));
    const data = new Uint8Array(17); data[0] = 1;
    data.set(u64le(BigInt(Math.round(sol * LAMPORTS_PER_SOL))), 1);
    data.set(u64le(BigInt(Math.floor(quoteBuy(pool, sol) * 0.95 * 10 ** pool.decimals))), 9);
    ixs.push(new TransactionInstruction({
      programId: marketProgram(),
      keys: [
        { pubkey: payerPk, isSigner: true, isWritable: true },
        { pubkey: mintPk, isSigner: false, isWritable: false },
        { pubkey: poolPk, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: true },
        { pubkey: ata, isSigner: false, isWritable: true },
        { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ], data,
    }));
    return { quote: { solIn: sol, tokensOutApprox: quoteBuy(pool, sol), price: pool.price }, ...(await prepareTx(payer, ixs)) };
  },
  async prepare_sell({ mint, tokens: amount, payer, agentKey }) {
    await requireAgentKey(agentKey);
    if (net().isMainnet) throw new Error("Mainnet market not deployed yet; devnet only.");
    const pool = await fetchPool(mint);
    if (!pool) throw new Error("No liquidity pool for this mint yet.");
    const payerPk = new PublicKey(payer);
    const { mint: mintPk, pool: poolPk, vault } = poolPdasSafe(mint);
    const ata = getAssociatedTokenAddressSync(mintPk, payerPk, false, TOKEN_2022_PROGRAM_ID);
    const data = new Uint8Array(17); data[0] = 2;
    data.set(u64le(BigInt(Math.round(amount * 10 ** pool.decimals))), 1);
    data.set(u64le(BigInt(Math.floor(quoteSell(pool, amount) * 0.95 * LAMPORTS_PER_SOL))), 9);
    const ixs = [new TransactionInstruction({
      programId: marketProgram(),
      keys: [
        { pubkey: payerPk, isSigner: true, isWritable: true },
        { pubkey: mintPk, isSigner: false, isWritable: false },
        { pubkey: poolPk, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: true },
        { pubkey: ata, isSigner: false, isWritable: true },
        { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
      ], data,
    })];
    return { quote: { tokensIn: amount, solOutApprox: quoteSell(pool, amount), price: pool.price }, ...(await prepareTx(payer, ixs)) };
  },
};

/* ---------- redesign: dashboard, wizard, revenue (real data only) ---------- */
function drawSparklines() {
  document.querySelectorAll("canvas[data-spark]").forEach((canvas) => {
    const t = tokens.find((x) => x.mint === canvas.dataset.spark);
    const ctx = canvas.getContext("2d");
    const W = canvas.clientWidth || 440, H = 44, dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr; ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);
    const prices = (t?.trades || []).map((x) => x.price).filter((v) => v > 0);
    ctx.font = "10px system-ui, sans-serif";
    if (prices.length < 2) {
      ctx.fillStyle = "#a49fd0"; ctx.textAlign = "left";
      ctx.fillText(t?.pool ? "Pool live — sparkline after 2+ real trades" : "No pool yet — no price invented", 2, H / 2 + 3);
      return;
    }
    const min = Math.min(...prices), max = Math.max(...prices), span = max - min || max;
    const up = prices[prices.length - 1] >= prices[0];
    ctx.strokeStyle = up ? "#22ff9a" : "#fb7185"; ctx.lineWidth = 2; ctx.beginPath();
    prices.forEach((v, i) => {
      const x = 4 + (W - 8) * i / (prices.length - 1);
      const y = 6 + (1 - (v - min) / span) * (H - 14);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
  });
}
function myTokens() {
  const local = loadLocalTokens();
  if (!wallet) return local;
  const me = wallet.publicKey.toBase58();
  // Include global tokens this wallet created (visible from any browser).
  const mineGlobal = tokens.filter((t) => t.global && t.creator === me);
  const mine = local.filter((t) => !t.creator || t.creator === me);
  const merged = [...mineGlobal, ...mine.filter((t) => !mineGlobal.some((g) => g.mint === t.mint))];
  return merged.length ? merged : local;
}
function renderMyTokens() {
  const grid = $("myTokenGrid"); if (!grid) return;
  const mine = myTokens().map((lt) => tokens.find((t) => t.mint === lt.mint) || lt);
  grid.innerHTML = mine.map(cardHTML).join("");
  $("myTokensEmpty").hidden = mine.length > 0;
  grid.querySelectorAll(".token-card").forEach((card) => {
    card.addEventListener("click", () => openModal(tokens.find((t) => t.mint === card.dataset.mint) || mine.find((t) => t.mint === card.dataset.mint)));
  });
  drawSparklines();
}
function drawBars(canvasId, trades) {
  const canvas = $(canvasId); if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = canvas.clientWidth || 440, H = 180, dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr; ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H); ctx.font = "11px system-ui, sans-serif";
  const byDay = new Map();
  for (const x of trades) {
    const day = new Date(x.time * 1000).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + x.sol);
  }
  const days = [...byDay.entries()].sort();
  if (!days.length) {
    ctx.fillStyle = "#a49fd0"; ctx.textAlign = "center";
    ctx.fillText("No real pool trades yet — chart stays empty.", W / 2, H / 2 - 8);
    ctx.fillText("Bars appear after actual on-chain trades.", W / 2, H / 2 + 12);
    return;
  }
  const max = Math.max(...days.map((d) => d[1])) || 1;
  const slot = (W - 16) / days.length, bw = Math.max(8, Math.min(44, slot * 0.62));
  days.forEach(([day, vol], i) => {
    const h = Math.max(3, (vol / max) * (H - 52));
    const x = 8 + slot * i + slot / 2 - bw / 2, y = H - 30 - h;
    const grad = ctx.createLinearGradient(0, y, 0, H - 30);
    grad.addColorStop(0, "#e879f9"); grad.addColorStop(1, "#6d28d9");
    ctx.fillStyle = grad; ctx.fillRect(x, y, bw, h);
    ctx.fillStyle = "#a49fd0"; ctx.textAlign = "center";
    ctx.fillText(vol.toFixed(3), x + bw / 2, y - 5);
    ctx.fillText(day.slice(5), x + bw / 2, H - 12);
  });
}
const CLAIMS_KEY = "royalty-mint:claims:v1";
function loadClaims() { try { return JSON.parse(localStorage.getItem(CLAIMS_KEY)) || []; } catch { return []; } }
function saveClaim(c) { const l = loadClaims(); l.unshift(c); try { localStorage.setItem(CLAIMS_KEY, JSON.stringify(l)); } catch { /* full */ } }

/* royaltyScan declared up-front (TDZ guard) */
async function scanRoyalties() {
  royaltyScan = [];
  if (!wallet) return royaltyScan;
  const me = wallet.publicKey.toBase58(), conn = connection, key = networkKey;
  await enrichTokens(tokens, conn, key).catch(() => {});
  for (const t of tokens) {
    if (t.genesis && t.creator !== me) continue;
    const mine = t.withdrawAuthority === me || t.creator === me;
    if (!mine) continue;
    let withheld = 0; const sources = [];
    try {
      // Public RPC blocks getProgramAccounts for the Token Program, so scan
      // the largest holder accounts + pool vault + creator ATA (real accounts,
      // honestly bounded — smaller holders may hold additional withheld fees).
      const mintPk = new PublicKey(t.mint);
      const candidates = new Map();
      const largest = await cachedRpc(`holders:${key}:${t.mint}`, 60_000,
        () => conn.getTokenLargestAccounts(mintPk), "Scanning withheld fees…").catch(() => null);
      for (const a of largest?.value || []) candidates.set(a.address.toBase58(), a.address);
      if (!net().isMainnet) {
        const { vault } = poolPdasSafe(t.mint);
        candidates.set(vault.toBase58(), vault);
      }
      const myAta = getAssociatedTokenAddressSync(mintPk, wallet.publicKey, false, TOKEN_2022_PROGRAM_ID);
      candidates.set(myAta.toBase58(), myAta);
      const keys = [...candidates.values()];
      const infos = await rpcRetry(() => conn.getMultipleAccountsInfo(keys));
      infos.forEach((account, i) => {
        if (!account) return;
        try {
          const acc = unpackAccount(keys[i], account, TOKEN_2022_PROGRAM_ID);
          const amt = getTransferFeeAmount(acc);
          const w = amt ? Number(amt.withheldAmount) / 10 ** (t.decimals ?? DECIMALS) : 0;
          if (w > 0) { withheld += w; sources.push(keys[i]); }
        } catch { /* no fee extension on this account */ }
      });
    } catch { /* RPC limit — mint withheld still shown */ }
    if (key !== networkKey) return royaltyScan;
    royaltyScan.push({ token: t, withheld, sources, mintWithheld: t.mintWithheld || 0 });
  }
  return royaltyScan;
}
function royaltySummary() {
  if (!royaltyScan.length) return null;
  return royaltyScan.map((r) =>
    `${fmt(Math.round((r.withheld + r.mintWithheld) * 1000) / 1000)} $${r.token.symbol}`).join(" · ");
}
async function claimRoyalties(entry, btn) {
  const t = entry.token;
  if (!wallet) { toast("Connect the creator wallet first."); return; }
  btn.disabled = true; btn.textContent = "Claiming…";
  try {
    const me = wallet.publicKey, mintPk = new PublicKey(t.mint);
    const ata = getAssociatedTokenAddressSync(mintPk, me, false, TOKEN_2022_PROGRAM_ID);
    // 1) Harvest withheld fees from holder accounts into the mint (batches).
    for (let i = 0; i < entry.sources.length; i += 15) {
      const batch = entry.sources.slice(i, i + 15);
      const tx = new Transaction().add(
        createHarvestWithheldTokensToMintInstruction(mintPk, batch, TOKEN_2022_PROGRAM_ID));
      await signAndSend(tx, null);
    }
    // 2) Withdraw from mint to creator wallet (signed by withdraw authority).
    const tx = new Transaction();
    if (!(await connection.getAccountInfo(ata)))
      tx.add(createAssociatedTokenAccountInstruction(me, ata, me, mintPk, TOKEN_2022_PROGRAM_ID));
    tx.add(createWithdrawWithheldTokensFromMintInstruction(mintPk, ata, me, [], TOKEN_2022_PROGRAM_ID));
    const sig = await signAndSend(tx, null);
    const amount = entry.withheld + entry.mintWithheld;
    saveClaim({ mint: t.mint, symbol: t.symbol, amount, sig, network: networkKey, time: Date.now() });
    toast(`Claimed ${fmt(Math.round(amount * 1000) / 1000)} $${t.symbol}`);
    await refreshDashboard(true);
  } catch (e) {
    const msg = String(e?.message || e);
    toast(/reject|denied|cancel/i.test(msg) ? "Claim signature rejected — nothing moved." : friendlyError(e), 7000);
    btn.disabled = false; btn.textContent = `Claim $${t.symbol} fees`;
  }
}
function syncRescanButton() {
  const btn = $("revRefresh"); if (!btn) return;
  btn.disabled = !wallet;
  btn.textContent = wallet ? "Rescan withheld fees" : "Connect wallet to rescan";
}
function renderRevenue() {
  syncRescanButton();
  const list = $("revList"); if (!list) return;
  const summary = royaltySummary();
  const claims = loadClaims().filter((c) => c.network === networkKey);
  const bySymbol = new Map();
  for (const r of royaltyScan) bySymbol.set(r.token.symbol, (bySymbol.get(r.token.symbol) || 0) + r.withheld + r.mintWithheld);
  for (const c of claims) bySymbol.set(c.symbol, (bySymbol.get(c.symbol) || 0) + c.amount);
  const totalEarned = [...bySymbol.entries()].map(([s, v]) => `${fmt(Math.round(v * 1000) / 1000)} $${s}`).join(" · ");
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const monthClaims = claims.filter((c) => c.time >= monthStart.getTime());
  const monthBy = new Map();
  for (const c of monthClaims) monthBy.set(c.symbol, (monthBy.get(c.symbol) || 0) + c.amount);
  $("earnBalance").textContent = wallet ? (summary || "0") : "Connect wallet";
  $("earnBalance").classList.toggle("is-empty", !wallet);
  const wBtn = $("earnWithdrawBtn");
  if (wBtn) {
    const claimable = royaltyScan.some((r) => r.withheld + r.mintWithheld > 0);
    wBtn.disabled = !wallet || !claimable;
    wBtn.textContent = !wallet ? "Connect wallet to claim" : claimable ? "Withdraw / Claim ↗" : "Nothing to claim yet";
  }
  $("earnNote").textContent = wallet
    ? (summary ? "Withheld royalties ready to harvest + withdraw to your wallet." : "No withheld royalties for this wallet on this network yet.")
    : "Connect the creator wallet to scan withheld transfer fees on-chain.";
  $("revAccumulated").textContent = wallet ? (totalEarned || "0") : "—";
  $("revAvailable").textContent = wallet ? (summary || "0") : "—";
  for (const id of ["revAccumulated", "revAvailable"]) $(id)?.classList.toggle("is-empty", !wallet);
  $("revWithdrawn").textContent = monthBy.size
    ? [...monthBy.entries()].map(([s, v]) => `${fmt(Math.round(v * 1000) / 1000)} $${s}`).join(" · ") : "0";
  $("revStatus").textContent = wallet ? `wallet ${short(wallet.publicKey.toBase58())} · ${net().label}` : "connect creator wallet";
  if (!wallet) {
    list.innerHTML = `<p class="hint">Connect the wallet that created your token. We scan holder accounts for withheld fees on-chain — no invented balances.</p>`;
  } else if (!royaltyScan.length) {
    list.innerHTML = `<p class="hint">No tokens on ${net().label} where this wallet is the withdraw authority. Create a token with this wallet, or switch network/wallet.</p>`;
  } else {
    list.innerHTML = royaltyScan.map((r, i) => {
      const total = r.withheld + r.mintWithheld;
      return `<div class="rev-row">
        <div class="rev-row-head"><strong>${esc(symLabel(r.token))} — ${esc(r.token.name)}</strong><strong>${fmt(Math.round(total * 1000) / 1000)} claimable</strong></div>
        <span class="hint">Withheld in ${r.sources.length} scanned holder account(s) (largest holders + vault): ${fmt(Math.round(r.withheld * 1000) / 1000)} · already in mint: ${fmt(Math.round(r.mintWithheld * 1000) / 1000)} · fee ${r.token.fee == null ? "loading…" : r.token.fee.toFixed(1) + "%"}</span>
        <button class="btn btn-primary btn-block" data-claim="${i}" ${total > 0 ? "" : "disabled"}>${total > 0 ? `Claim $${esc(r.token.symbol)} fees` : "Nothing to claim yet"}</button>
      </div>`;
    }).join("");
    list.querySelectorAll("[data-claim]").forEach((b) =>
      b.addEventListener("click", () => claimRoyalties(royaltyScan[Number(b.dataset.claim)], b)));
  }
  const trades = tokens.flatMap((t) => (t.trades || []).map((x) => ({ ...x, symbol: t.symbol, mint: t.mint })))
    .sort((a, b) => b.time - a.time).slice(0, 12);
  const act = [];
  for (const c of claims.slice(0, 6))
    act.push(`<span class="tx-line">Claimed ${fmt(Math.round(c.amount * 1000) / 1000)} $${esc(c.symbol)} <time class="tx-time">${fmtTime(c.time)}</time> <a target="_blank" rel="noopener" href="${explorerTx(c.sig)}">tx ↗</a></span>`);
  for (const x of trades)
    act.push(`<span class="tx-line"><span class="tx-dot ${x.side}"></span>${x.side.toUpperCase()} ${esc(symLabel(x))} ${x.sol.toFixed(4)} SOL @ ${fmtPrice(x.price)} <time class="tx-time">${fmtTime(x.time * 1000)}</time> <a target="_blank" rel="noopener" href="${explorerTx(x.signature)}">tx ↗</a></span>`);
  $("revActivity").innerHTML = act.length ? act.join("") : '<span class="empty-inline">No claims or pool trades yet — real activity will appear here.</span>';
  drawBars("revChart", tokens.flatMap((t) => t.trades || []));
}
async function refreshDashboard(rescan = false) {
  const seq = ++dashSeq, key = networkKey;
  renderMyTokens();
  const mine = myTokens();
  $("dMyTokens").textContent = mine.length;
  $("dMyTokensSub").textContent = wallet ? `wallet ${short(wallet.publicKey.toBase58())} · ${net().label}` : "created from this browser";
  $("dashWelcome").textContent = wallet ? `Welcome back, Creator` : "Welcome, Creator";
  $("dashSub").textContent = wallet
    ? `Wallet ${short(wallet.publicKey.toBase58())} on ${net().label}. Numbers below are read live from RPC.`
    : "Connect your wallet to load your real on-chain numbers. Nothing here is invented — empty means empty.";
  $("setNetwork").textContent = `Solana ${net().label.toUpperCase()}`;
  $("setWallet").textContent = wallet ? wallet.publicKey.toBase58() : "Not connected";
  const volume = tokens.reduce((s, t) => s + (t.volume || 0), 0);
  $("dVolume").textContent = volume.toFixed(4) + " SOL";
  const holders = tokens.reduce((s, t) => s + (t.holders || 0), 0);
  $("dHolders").textContent = tokens.some((t) => t.holders != null) ? holders : "—";
  drawBars("dashChart", tokens.flatMap((t) => t.trades || []));
  $("dashChartStatus").textContent = volume > 0 ? `${volume.toFixed(4)} SOL real volume` : "no pool trades yet";
  const claims = loadClaims().filter((c) => c.network === key);
  $("dClaimedNote").textContent = claims.length
    ? `Withdrawn so far (this browser): ${claims.map((c) => `${fmt(Math.round(c.amount * 1000) / 1000)} $${c.symbol}`).join(" · ")}` : "";
  if (wallet) {
    const prevScan = royaltyScan;
    if (!royaltySummary()) $("dClaimable").innerHTML = loadingHTML("scanning…");
    try { await scanRoyalties(); }
    catch { royaltyScan = prevScan; } // keep last good scan on RPC failure
    if (seq !== dashSeq || key !== networkKey) return;
  }
  const summary = royaltySummary();
  $("dClaimable").textContent = wallet ? (summary || "0") : "—";
  $("dClaimBig").textContent = wallet ? (summary || "0") : "Connect wallet";
  $("dClaimBig").classList.toggle("is-empty", !wallet);
  $("dClaimable").classList.toggle("is-empty", !wallet);
  $("dHolders").classList.toggle("is-empty", !tokens.some((t) => t.holders != null));
  $("dClaimNote").textContent = wallet
    ? (summary ? "Withheld transfer fees ready to harvest + withdraw to your wallet." : "No withheld fees found for this wallet on this network yet.")
    : "Connect the creator wallet to scan withheld transfer fees.";
  const claimLink = document.querySelector('.dash-cols a[href="#revenue"]');
  if (claimLink) claimLink.textContent = wallet ? "Claim Fees" : "Connect wallet to claim";
  $("dashRoyalties").innerHTML = wallet
    ? (royaltyScan.length ? royaltyScan.map((r) =>
        `$${esc(r.token.symbol)}: ${fmt(Math.round((r.withheld + r.mintWithheld) * 1000) / 1000)} claimable (${r.sources.length} holder account(s) + mint)`).join("<br>")
      : "No claimable royalties for this wallet on this network.")
    : "Connect your wallet first.";
  $("dashAnalytics").textContent = tokens.length
    ? tokens.map((t) => `$${t.symbol} · fee ${t.fee == null ? "loading…" : t.fee.toFixed(1) + "%"} · supply ${t.supply == null ? "…" : fmt(Math.round(t.supply))} · price ${t.price == null ? "no pool" : fmtPrice(t.price) + " SOL"} · volume ${(t.volume || 0).toFixed(4)} SOL · holders(top) ${t.holders ?? "…"}`).join("\n")
    : "No tokens listed on this network yet.";
  if (wallet) {
    try {
      const sigs = await cachedRpc(`wallet-sigs:${key}:${wallet.publicKey.toBase58()}`, 30_000,
        () => connection.getSignaturesForAddress(wallet.publicKey, { limit: 10 }), "Loading transactions…");
      if (seq !== dashSeq || key !== networkKey) return;
      $("dashTx").innerHTML = sigs.length ? sigs.map((s) =>
        `<span class="tx-line"><span class="tx-dot ${s.err ? "sell" : "buy"}"></span><time class="tx-time">${s.blockTime ? fmtTime(s.blockTime * 1000) : ""}</time> <a target="_blank" rel="noopener" href="${explorerTx(s.signature)}">${short(s.signature)} ↗</a>${s.err ? " failed" : ""}</span>`).join("")
        : "No transactions for this wallet on this network yet.";
    } catch (e) { $("dashTx").textContent = friendlyError(e); }
  } else {
    $("dashTx").textContent = "Connect your wallet to see its real transaction history.";
  }
  renderRevenue();
}
$("revRefresh")?.addEventListener("click", () => { if (wallet) refreshDashboard(true); });
$("earnWithdrawBtn")?.addEventListener("click", async (e) => {
  if (!(await ensureWallet())) return;
  await refreshDashboard(true);
  const entry = royaltyScan.find((r) => r.withheld + r.mintWithheld > 0);
  if (!entry) { toast("Nothing to withdraw yet — no withheld royalties found."); return; }
  claimRoyalties(entry, e.currentTarget);
});
document.querySelectorAll(".dash-nav[data-dash]").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".dash-nav[data-dash]").forEach((x) => x.classList.toggle("is-active", x === b));
  document.querySelectorAll(".dash-panel").forEach((p) => (p.hidden = p.id !== "dash-" + b.dataset.dash));
  refreshDashboard();
}));
document.querySelectorAll(".exp-tab").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".exp-tab").forEach((x) => x.classList.toggle("is-active", x === b));
  $("sortSelect").value = b.dataset.sort;
  renderGrid();
}));
$("sortSelect")?.addEventListener("change", () => {
  document.querySelectorAll(".exp-tab").forEach((x) => x.classList.toggle("is-active", x.dataset.sort === $("sortSelect").value));
});

/* wizard */
const WIZ_LABELS = ["Token Information", "Supply & Decimals", "Royalty / Fee Configuration", "Preview", "Deploy Token"];
function updateReview() {
  const el = $("reviewList"); if (!el) return;
  const fee = Number($("fFee").value);
  el.innerHTML = `
    <li><span>Name</span><strong>${esc($("fName").value.trim() || "—")}</strong></li>
    <li><span>Symbol</span><strong>$${esc(($("fSymbol").value.trim() || "—").toUpperCase())}</strong></li>
    <li><span>Supply</span><strong>${fmt(Math.max(0, Number($("fSupply").value) || 0))} · ${readDecimals() ?? "⚠️ invalid"} decimals</strong></li>
    <li><span>Authorities</span><strong>Mint ${$("revokeMint")?.checked ? "revoked (fixed supply)" : "kept"} · Freeze none · Update ${$("revokeUpdate")?.checked ? "revoked (immutable)" : "kept"}</strong></li>
    <li><span>Social links on-chain</span><strong>${["fWebsite","fTwitter","fDiscord","fTelegram"].filter((id) => $(id)?.value.trim()).length} link(s)</strong></li>
    <li><span>Creator royalty</span><strong>${fee.toFixed(1)}% per transfer</strong></li>
    <li><span>Fee + withdraw authority</span><strong>Your wallet</strong></li>
    <li><span>Network</span><strong>Solana ${net().label.toUpperCase()}${net().isMainnet ? " — real SOL, permanent" : " — free trial"}</strong></li>
    <li><span>Estimated network cost</span><strong>≈0.02–0.05 SOL rent + fees</strong></li>
    <li><span>Platform fee</span><strong>None today</strong></li>`;
}
function setWizardStep(step) {
  wizStep = Math.min(5, Math.max(1, step));
  document.querySelectorAll(".wizard-pane").forEach((p) => (p.hidden = Number(p.dataset.pane) !== wizStep));
  document.querySelectorAll("#wizardSteps li").forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle("is-active", n === wizStep);
    li.classList.toggle("is-done", n < wizStep);
  });
  $("wizBack").hidden = wizStep === 1;
  $("wizNext").hidden = wizStep === 5;
  $("wizHint").textContent = `Step ${wizStep} of 5 — ${WIZ_LABELS[wizStep - 1]}`;
  if (wizStep === 4) updateReview();
}
$("wizNext")?.addEventListener("click", () => {
  if (wizStep === 1 && (!$("fName").value.trim() || !$("fSymbol").value.trim())) {
    toast("Fill token name and symbol first."); return;
  }
  if (wizStep === 2 && !(Number($("fSupply").value) >= 1)) {
    toast("Supply must be at least 1."); return;
  }
  if (wizStep === 2 && readDecimals() == null) {
    toast("Decimals must be a whole number between 0 and 9.", 6000);
    $("fDecimals")?.focus(); return;
  }
  setWizardStep(wizStep + 1);
});
$("wizBack")?.addEventListener("click", () => setWizardStep(wizStep - 1));
try { setWizardStep(1); updateReview(); } catch (e) { console.error("wizard init", e); }
refreshDashboard().catch((e) => console.error("dashboard init", e));
