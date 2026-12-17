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
} from "@solana/spl-token";
import {
  createInitializeInstruction as createInitializeMetadataInstruction,
  createUpdateFieldInstruction, pack as packMetadata,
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
let connection = new Connection(NETWORKS.devnet.rpc, "confirmed");
const net = () => NETWORKS[networkKey];
const explorerAddress = (mint) => `https://explorer.solana.com/address/${mint}${net().explorerSuffix}`;
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}${net().explorerSuffix}`;
const GENESIS_MINT = "BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59"; // devnet only
// RoyaltyMint Market bonding-curve program (our own program, devnet).
// Mainnet trading stays disabled until the program is deployed there.
const MARKET_PROGRAM_ID = "EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9";
const DECIMALS = 6;

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString("en-US");
const short = (a) => a.slice(0, 4) + "…" + a.slice(-4);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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
    const lamports = await conn.getBalance(pk);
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
  refreshBalance();
}

async function connectWallet() {
  const found = detectProvider();
  if (!found) {
    toast("No Solana wallet found — install Phantom, then reload.", 6000);
    window.open("https://phantom.com/download", "_blank", "noopener");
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
    toast("Wallet connection rejected or failed: " + (e?.message || e), 6000);
    return null;
  }
}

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
function rebuildTokens() {
  // Genesis exists on devnet only; mainnet lists this browser's mainnet mints.
  tokens = [...(net().isMainnet ? [] : [genesis]), ...loadLocalTokens()];
}

async function enrichOnChain(t, conn = connection) {
  try {
    const mintPk = new PublicKey(t.mint);
    const info = await getMint(conn, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID);
    t.supply = Number(info.supply) / 10 ** info.decimals;
    t.decimals = info.decimals;
    const feeCfg = getTransferFeeConfig(info);
    if (feeCfg) t.fee = feeCfg.newerTransferFee.transferFeeBasisPoints / 100;
    if (!t.name || t.genesis) {
      const meta = await getTokenMetadata(conn, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID).catch(() => null);
      if (meta?.name) { t.name = meta.name; t.symbol = meta.symbol || t.symbol; }
    }
    if (!net().isMainnet) {
      const pool = await fetchPool(t.mint, conn).catch(() => null);
      t.price = pool ? pool.price : null;
      t.pool = pool;
    }
  } catch { /* RPC hiccup — card shows what we have */ }
  return t;
}
function enrichAndRender() {
  const conn = connection, key = networkKey, list = tokens;
  Promise.all(list.map((t) => enrichOnChain(t, conn))).then(() => {
    if (key === networkKey) renderGrid();
  });
}

function cardHTML(t) {
  const img = t.image
    ? `<img class="token-img" src="${esc(t.image)}" alt="" style="object-fit:cover">`
    : `<div class="token-img" style="background:#1c1c36">👑</div>`;
  return `
  <article class="token-card" data-mint="${esc(t.mint)}" tabindex="0" role="button" aria-label="View ${esc(t.name)} details">
    <div class="token-top">${img}
      <div>
        <div class="token-name">${esc(t.name)}${t.genesis ? ' <span class="fee-pill">GENESIS</span>' : ""}</div>
        <div class="token-symbol">$${esc(t.symbol)} · ${net().label.toLowerCase()}</div>
      </div>
    </div>
    <p class="token-desc">${esc(t.desc || "")}</p>
    <div class="token-meta">
      <span>Creator fee</span><strong><span class="fee-pill">${t.fee == null ? "…" : t.fee.toFixed(1) + "%"}</span></strong>
      <span>Supply (on-chain)</span><strong>${t.supply == null ? "…" : fmt(Math.round(t.supply))}</strong>
      <span>Mint</span><strong>${short(t.mint)}</strong>
      <span>Pool price</span><strong>${t.price == null ? (net().isMainnet ? "mainnet soon" : "no pool yet") : t.price.toExponential(3) + " SOL"}</strong>
    </div>
  </article>`;
}

function renderGrid() {
  const q = $("searchInput").value.trim().toLowerCase();
  const sort = $("sortSelect").value;
  let list = tokens.filter((t) => !q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q));
  if (sort === "fee") list = [...list].sort((a, b) => (b.fee ?? -1) - (a.fee ?? -1));
  else if (sort === "supply") list = [...list].sort((a, b) => (b.supply ?? -1) - (a.supply ?? -1));
  else list = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  $("tokenGrid").innerHTML = list.map(cardHTML).join("");
  $("noTokensState").hidden = tokens.length > 0;
  $("emptyState").hidden = !(tokens.length > 0 && list.length === 0);
  $("statTokens").textContent = tokens.length;
  const tick = tokens.length
    ? tokens.map((t) =>
        `<span>$${esc(t.symbol)} <b>${t.fee == null ? "" : t.fee.toFixed(1) + "% creator fee"}</b> · ${net().label.toLowerCase()}</span>`).join("")
    : `<span>No ${net().label.toLowerCase()} tokens from this browser yet — <b>create the first one</b></span>`;
  $("tickerTrack").innerHTML = tick + tick;
}
$("searchInput").addEventListener("input", renderGrid);
$("sortSelect").addEventListener("change", renderGrid);

/* ---------- detail modal ---------- */
function openModal(t) {
  $("modalContent").innerHTML = `
    <div class="token-top">
      ${t.image ? `<img class="token-img" src="${esc(t.image)}" alt="" style="width:64px;height:64px;object-fit:cover">`
                : `<div class="token-img" style="background:#1c1c36;width:64px;height:64px;font-size:2.1rem">👑</div>`}
      <div>
        <div class="token-name" id="modalTitle" style="font-size:1.4rem">${esc(t.name)}</div>
        <div class="token-symbol">$${esc(t.symbol)} · Solana ${net().label.toLowerCase()}</div>
      </div>
    </div>
    <p class="token-desc" style="min-height:0;margin:.6rem 0 1rem">${esc(t.desc || "")}</p>
    <ul class="preview-list">
      <li><span>Creator fee (unbypassable)</span><strong>${t.fee == null ? "…" : t.fee.toFixed(1) + "% per transfer"}</strong></li>
      <li><span>Supply (on-chain)</span><strong>${t.supply == null ? "…" : fmt(Math.round(t.supply))}</strong></li>
      <li><span>Standard</span><strong>Token-2022 TransferFee</strong></li>
      <li><span>Mint</span><strong style="word-break:break-all">${esc(t.mint)}</strong></li>
    </ul>
    <div class="chart-box">
      <div class="chart-head"><strong id="chartTitle">📈 Price (bonding curve)</strong><span id="chartStatus">Loading from RPC…</span></div>
      <canvas id="activityChart" class="activity-chart" width="440" height="180" aria-label="Price candlestick chart from real pool trades"></canvas>
      <p class="hint" id="chartHint">Candles are built from real RoyaltyMint Market trades parsed from on-chain program logs.</p>
    </div>
    <div class="trade-box" id="tradeBox"><p class="hint">Loading market…</p></div>
    <a class="btn btn-primary btn-block" style="text-align:center" target="_blank" rel="noopener"
       href="${esc(explorerAddress(t.mint))}">View on Solana Explorer ↗</a>
    <p class="hint center" style="margin-top:.6rem">${net().isMainnet ? "Mainnet token — real, permanent. Trading opens after the market program is deployed to mainnet." : "Devnet token, no real value. Trade it on the bonding curve above."}</p>`;
  $("modalBackdrop").hidden = false;
  loadMarket(t);
}
function closeModal() { $("modalBackdrop").hidden = true; }

/* ---------- candlestick: on-chain transfer activity (NOT price) ---------- */
// Real data only: recent signatures for the mint, parsed token-balance
// changes for this mint = tokens moved per transaction. No pool exists,
// so there is no market price to chart — candles aggregate transfer volume.
let chartSeq = 0;
async function loadActivityChart(t) {
  const seq = ++chartSeq, conn = connection, key = networkKey;
  const status = () => $("chartStatus");
  try {
    const sigs = await conn.getSignaturesForAddress(new PublicKey(t.mint), { limit: 50 });
    const ok = sigs.filter((s) => !s.err && s.blockTime);
    if (!ok.length) { if (seq === chartSeq && status()) status().textContent = "No on-chain transfers yet"; drawCandles([]); return; }
    // Public RPC has no batch parsed-transactions method; fetch per signature.
    const txs = await Promise.all(ok.map((s) =>
      conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null)));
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
  $("tokensTitle").textContent = `🔥 Creator tokens on ${lower}`;
  $("tokensHint").innerHTML = n.isMainnet
    ? `Honest listing: mainnet tokens created from <em>this browser</em> (saved locally, per network). A global indexer/backend is coming — supply and fee are read live from mainnet RPC.`
    : `Honest listing: the genesis example below plus tokens created from <em>this browser</em> on devnet (saved locally, per network). A global indexer/backend is coming — supply and fee are read live from devnet RPC.`;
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
  connection = new Connection(net().rpc, "confirmed");
  rebuildTokens();
  applyNetworkUI();
  renderGrid();
  enrichAndRender();
  refreshBalance();
  toast(net().isMainnet
    ? "Mainnet selected — real SOL. Set your wallet network to Mainnet too. ⚠️"
    : "Devnet selected — free trial, no real SOL. Set your wallet network to Devnet too.", 6000);
}
document.querySelectorAll(".net-btn").forEach((b) =>
  b.addEventListener("click", () => switchNetwork(b.dataset.network)));

/* ---------- create form + preview ---------- */
let imageDataUrl = "";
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
  $("simResult").innerHTML =
    `Receiver gets <strong>${fmt(Math.round(amt - cut))}</strong> · You earn <strong>${fmt(Math.round(cut))}</strong> automatically.`;
}
["fName", "fSymbol", "fDesc", "fFee", "fSupply", "simAmount"].forEach((id) =>
  $(id).addEventListener("input", updatePreview));
$("fImage").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { imageDataUrl = reader.result; $("pImage").src = imageDataUrl; };
  reader.readAsDataURL(file);
});
updatePreview();
rebuildTokens();
applyNetworkUI();
renderGrid();
enrichAndRender();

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
    const maxFee = BigInt(Math.max(1, Math.round(supply * 0.01))) * 10n ** BigInt(DECIMALS); // cap 1% of supply per transfer
    const metadata = {
      updateAuthority: payer, mint, name, symbol, uri,
      additionalMetadata: desc ? [["description", desc]] : [],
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
      createInitializeMintInstruction(mint, DECIMALS, payer, null, TOKEN_2022_PROGRAM_ID),
      createInitializeMetadataInstruction({
        programId: TOKEN_2022_PROGRAM_ID, metadata: mint,
        updateAuthority: payer, mint, mintAuthority: payer, name, symbol, uri,
      }),
      ...(desc ? [createUpdateFieldInstruction({
        programId: TOKEN_2022_PROGRAM_ID, metadata: mint,
        updateAuthority: payer, field: "description", value: desc,
      })] : []),
      createAssociatedTokenAccountInstruction(payer, ata, payer, mint, TOKEN_2022_PROGRAM_ID),
      createMintToInstruction(mint, ata, payer, BigInt(supply) * 10n ** BigInt(DECIMALS), [], TOKEN_2022_PROGRAM_ID),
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
      fee: feePct, supply,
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
    toast(`$${symbol} is live on ${lower} 👑`);
    document.getElementById("tokens").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    const msg = String(err?.message || err);
    status.textContent = /reject|denied|cancel/i.test(msg)
      ? "Signature rejected in wallet — nothing was created, no SOL spent."
      : "Failed: " + msg;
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
async function fetchPool(mintStr, conn = connection) {
  const { pool, vault } = poolPdasSafe(mintStr);
  const info = await conn.getAccountInfo(pool);
  if (!info || info.data.length < 128) return null;
  const d = info.data;
  if (new TextDecoder().decode(d.slice(0, 8)) !== "RMPOOL01") return null;
  const solReserve = Number(readU64le(d, 72)) / LAMPORTS_PER_SOL;
  const decimals = d[96];
  const tokenReserve = Number(readU64le(d, 80)) / 10 ** decimals;
  const virtualSol = Number(readU64le(d, 88)) / LAMPORTS_PER_SOL;
  const price = tokenReserve > 0 ? (virtualSol + solReserve) / tokenReserve : 0;
  return { pool: pool.toBase58(), vault: vault.toBase58(), solReserve, tokenReserve, virtualSol, decimals, price };
}
async function fetchTrades(mintStr, conn = connection, limit = 50) {
  const { pool } = poolPdasSafe(mintStr);
  const sigs = await conn.getSignaturesForAddress(pool, { limit });
  const ok = sigs.filter((x) => !x.err && x.blockTime);
  const txs = await Promise.all(ok.map((x) =>
    conn.getTransaction(x.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null)));
  const trades = [];
  txs.forEach((tx, i) => {
    for (const line of tx?.meta?.logMessages || []) {
      const m = line.match(/RM_TRADE side=(buy|sell) mint=\S+ sol=(\d+) tokens=(\d+) price_e6=(\d+)/);
      if (m) trades.push({
        side: m[1], sol: Number(m[2]) / LAMPORTS_PER_SOL,
        tokens: Number(m[3]), price: Number(m[4]) / 1e6 / LAMPORTS_PER_SOL,
        time: ok[i].blockTime, signature: ok[i].signature,
      });
    }
  });
  return trades.sort((a, b) => a.time - b.time);
}
const fmtPrice = (v) => v >= 0.001 ? v.toFixed(6) : v.toExponential(2);

let tradeSide = "buy";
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
        <strong>🏊 No liquidity pool yet for $${esc(t.symbol)}</strong>
        <p class="hint" style="margin:.5rem 0">Create the bonding-curve pool: deposit tokens + a little devnet SOL. Price starts on the curve and moves with every real trade. Creator transfer fee still applies to every trade.</p>
        <div class="trade-row"><input id="poolTokens" type="number" placeholder="Tokens to deposit" min="1"><input id="poolSol" type="number" placeholder="SOL (e.g. 0.1)" min="0" step="0.01"></div>
        <button class="btn btn-primary btn-block" id="createPoolBtn" style="margin-top:.7rem">Create pool on devnet</button>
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
      <span>Market cap</span><strong>${mcap == null ? "…" : mcap.toFixed(4) + " SOL"}</strong></div>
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
    box.innerHTML = `<p class="hint">Market could not load from RPC: ${esc(e?.message || e)}</p>`;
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
    toast("Pool live — trading open 🏊");
    await loadMarket(t); refreshBalance();
  } catch (e) {
    status.textContent = "Failed: " + (e?.message || e);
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
      ? "Signature rejected — nothing traded." : "Failed: " + msg;
  }
}

/* ---------- Explore plugins (real RPC / wallet data only) ---------- */
async function rpcTokenInfo(mintStr) {
  const mintPk = new PublicKey(mintStr.trim());
  const info = await getMint(connection, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID);
  const feeCfg = getTransferFeeConfig(info);
  const meta = await getTokenMetadata(connection, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID).catch(() => null);
  return {
    mint: mintPk.toBase58(), name: meta?.name || null, symbol: meta?.symbol || null,
    decimals: info.decimals, supply: Number(info.supply) / 10 ** info.decimals,
    creatorFeePct: feeCfg ? feeCfg.newerTransferFee.transferFeeBasisPoints / 100 : 0,
  };
}
$("plugFeeBtn")?.addEventListener("click", async () => {
  const out = $("plugFeeOut");
  try {
    const t = await rpcTokenInfo($("plugFeeMint").value);
    const amt = Number($("plugFeeAmount").value) || 0;
    const fee = amt * t.creatorFeePct / 100;
    out.textContent = `$${t.symbol || "?"} creator fee on-chain: ${t.creatorFeePct}%\nTransfer ${fmt(amt)} → receiver gets ${fmt(Math.round((amt - fee) * 100) / 100)}, creator earns ${fmt(Math.round(fee * 100) / 100)} automatically.`;
  } catch (e) { out.textContent = "Could not read mint from RPC: " + (e?.message || e); }
});
$("plugPortfolioBtn")?.addEventListener("click", async () => {
  const out = $("plugPortfolioOut");
  if (!(await ensureWallet())) { out.textContent = "Connect your wallet first."; return; }
  try {
    out.textContent = "Loading from RPC…";
    const res = await connection.getParsedTokenAccountsByOwner(wallet.publicKey, { programId: TOKEN_2022_PROGRAM_ID });
    const rows = res.value.map(({ account }) => {
      const i = account.data.parsed.info;
      return { mint: i.mint, amount: i.tokenAmount.uiAmount || 0 };
    }).filter((r) => r.amount > 0);
    const sol = await connection.getBalance(wallet.publicKey) / LAMPORTS_PER_SOL;
    out.textContent = `Wallet ${short(wallet.publicKey.toBase58())} · ${sol.toFixed(4)} SOL (${net().label})\n` +
      (rows.length ? rows.map((r) => `${short(r.mint)}  ${fmt(r.amount)}`).join("\n") : "No Token-2022 balances.");
  } catch (e) { out.textContent = "RPC error: " + (e?.message || e); }
});
$("plugExploreBtn")?.addEventListener("click", async () => {
  const out = $("plugExploreOut");
  try {
    const t = await rpcTokenInfo($("plugExploreMint").value);
    const pool = net().isMainnet ? null : await fetchPool(t.mint).catch(() => null);
    out.textContent = `${t.name || "Unknown"} ($${t.symbol || "?"})\nMint: ${t.mint}\nSupply: ${fmt(t.supply)} · Decimals: ${t.decimals}\nCreator fee: ${t.creatorFeePct}% per transfer\nPool price: ${pool ? fmtPrice(pool.price) + " SOL · mcap " + (pool.price * t.supply).toFixed(4) + " SOL" : "no pool yet"}`;
  } catch (e) { out.textContent = "Could not read mint from RPC: " + (e?.message || e); }
});
$("plugTradesBtn")?.addEventListener("click", async () => {
  const out = $("plugTradesOut");
  try {
    const trades = await fetchTrades($("plugTradesMint").value.trim());
    out.textContent = trades.length
      ? trades.slice(-20).reverse().map((x) =>
          `${new Date(x.time * 1000).toLocaleString()} ${x.side.toUpperCase()} ${x.sol.toFixed(4)} SOL @ ${fmtPrice(x.price)} SOL`).join("\n")
      : "No pool trades yet for this mint.";
  } catch (e) { out.textContent = "RPC error: " + (e?.message || e); }
});
$("plugHoldersBtn")?.addEventListener("click", async () => {
  const out = $("plugHoldersOut");
  try {
    const res = await connection.getTokenLargestAccounts(new PublicKey($("plugHoldersMint").value.trim()));
    out.textContent = res.value.filter((a) => a.uiAmount > 0)
      .map((a, i) => `#${i + 1} ${short(a.address.toBase58())}  ${fmt(a.uiAmount)}`).join("\n") || "No holders found.";
  } catch (e) { out.textContent = "RPC error: " + (e?.message || e); }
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
    renderCommunityPlugins();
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
  agentKeyStatus();
  toast("Agent key generated — copy it now, shown once 🤖", 8000);
  const el = $("agentKeyStatus");
  el.innerHTML = `Your agent key (shown once, copy now): <code style="color:var(--accent);word-break:break-all">${esc(key)}</code><br>Only its hash is stored in this browser. Revoke anytime below.`;
});
$("agentKeyRevokeBtn")?.addEventListener("click", () => {
  localStorage.removeItem(AGENT_KEY_HASH);
  agentKeyStatus();
  toast("Agent key revoked — prepare-actions locked 🔒");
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
    return tokens.map((t) => ({ mint: t.mint, name: t.name, symbol: t.symbol, fee: t.fee, supply: t.supply, price: t.price ?? null, network: networkKey }));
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
