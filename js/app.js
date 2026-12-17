// RoyaltyMint — LIVE on Solana devnet AND mainnet. Real wallet, real
// Token-2022 mints. Devnet (default) = free trial, no real SOL needed.
// Mainnet = real SOL, permanent tokens, explicit confirmation required.
// No backend, no secrets: the user's wallet signs everything.
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL,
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
      <div class="chart-head"><strong>📊 On-chain transfer activity</strong><span id="chartStatus">Loading from RPC…</span></div>
      <canvas id="activityChart" class="activity-chart" width="440" height="180" aria-label="Candlestick chart of on-chain transfer activity"></canvas>
      <p class="hint">Candles show transfer volume per interval (open = first transfer, close = last, wicks = min–max). This is activity, <strong>not price</strong> — no liquidity pool or market price exists yet.</p>
    </div>
    <a class="btn btn-primary btn-block" style="text-align:center" target="_blank" rel="noopener"
       href="${esc(explorerAddress(t.mint))}">View on Solana Explorer ↗</a>
    <p class="hint center" style="margin-top:.6rem">Trading needs a DEX liquidity pool — coming next. ${net().isMainnet ? "Mainnet token — real, permanent." : "Devnet token, no real value."}</p>`;
  $("modalBackdrop").hidden = false;
  loadActivityChart(t);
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
function drawCandles(candles) {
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
    ctx.fillText(fmt(Math.round(v)), W - padR + 6, yy + 4);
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
