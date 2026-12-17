// RoyaltyMint — LIVE on Solana devnet. Real wallet, real Token-2022 mints.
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

const RPC = "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const GENESIS_MINT = "BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59";
const LS_KEY = "royalty-mint:tokens:v1";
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
  if (!wallet) { $("walletBalance").hidden = true; return; }
  try {
    const lamports = await connection.getBalance(wallet.publicKey);
    $("walletBalance").textContent = (lamports / LAMPORTS_PER_SOL).toFixed(3) + " SOL (devnet)";
    $("walletBalance").hidden = false;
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
    toast(`${found.name} connected on devnet: ${short(wallet.publicKey.toBase58())} ✅`);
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

/* ---------- token listing: genesis + this browser, on-chain data ---------- */
function loadLocalTokens() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || []; } catch { return []; }
}
function saveLocalToken(t) {
  const list = loadLocalTokens().filter((x) => x.mint !== t.mint);
  list.unshift(t);
  try { localStorage.setItem(LS_KEY, JSON.stringify(list)); } catch { /* storage full (image) */ }
}

const genesis = {
  mint: GENESIS_MINT, name: "RoyaltyMint Genesis", symbol: "GENESIS",
  desc: "Our first live devnet mint: 1% transfer fee, minted 1,000, transferred 100 → 99 arrived, fee harvested back.",
  image: "", creator: "alifuru", createdAt: 0, genesis: true,
  fee: null, supply: null,
};
let tokens = [genesis, ...loadLocalTokens()];

async function enrichOnChain(t) {
  try {
    const mintPk = new PublicKey(t.mint);
    const info = await getMint(connection, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID);
    t.supply = Number(info.supply) / 10 ** info.decimals;
    t.decimals = info.decimals;
    const feeCfg = getTransferFeeConfig(info);
    if (feeCfg) t.fee = feeCfg.newerTransferFee.transferFeeBasisPoints / 100;
    if (!t.name || t.genesis) {
      const meta = await getTokenMetadata(connection, mintPk, "confirmed", TOKEN_2022_PROGRAM_ID).catch(() => null);
      if (meta?.name) { t.name = meta.name; t.symbol = meta.symbol || t.symbol; }
    }
  } catch { /* RPC hiccup — card shows what we have */ }
  return t;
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
        <div class="token-symbol">$${esc(t.symbol)} · devnet</div>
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
  $("emptyState").hidden = list.length > 0;
  $("statTokens").textContent = tokens.length;
  const tick = tokens.map((t) =>
    `<span>$${esc(t.symbol)} <b>${t.fee == null ? "" : t.fee.toFixed(1) + "% creator fee"}</b> · devnet</span>`).join("");
  $("tickerTrack").innerHTML = tick + tick;
}
$("searchInput").addEventListener("input", renderGrid);
$("sortSelect").addEventListener("change", renderGrid);
renderGrid();
Promise.all(tokens.map(enrichOnChain)).then(renderGrid);

/* ---------- detail modal ---------- */
function openModal(t) {
  $("modalContent").innerHTML = `
    <div class="token-top">
      ${t.image ? `<img class="token-img" src="${esc(t.image)}" alt="" style="width:64px;height:64px;object-fit:cover">`
                : `<div class="token-img" style="background:#1c1c36;width:64px;height:64px;font-size:2.1rem">👑</div>`}
      <div>
        <div class="token-name" id="modalTitle" style="font-size:1.4rem">${esc(t.name)}</div>
        <div class="token-symbol">$${esc(t.symbol)} · Solana devnet</div>
      </div>
    </div>
    <p class="token-desc" style="min-height:0;margin:.6rem 0 1rem">${esc(t.desc || "")}</p>
    <ul class="preview-list">
      <li><span>Creator fee (unbypassable)</span><strong>${t.fee == null ? "…" : t.fee.toFixed(1) + "% per transfer"}</strong></li>
      <li><span>Supply (on-chain)</span><strong>${t.supply == null ? "…" : fmt(Math.round(t.supply))}</strong></li>
      <li><span>Standard</span><strong>Token-2022 TransferFee</strong></li>
      <li><span>Mint</span><strong style="word-break:break-all">${esc(t.mint)}</strong></li>
    </ul>
    <a class="btn btn-primary btn-block" style="text-align:center" target="_blank" rel="noopener"
       href="https://explorer.solana.com/address/${esc(t.mint)}?cluster=devnet">View on Solana Explorer ↗</a>
    <p class="hint center" style="margin-top:.6rem">Trading needs a DEX liquidity pool — coming next. Devnet token, no real value.</p>`;
  $("modalBackdrop").hidden = false;
}
function closeModal() { $("modalBackdrop").hidden = true; }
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

/* ---------- create token: real devnet transaction ---------- */
async function pollConfirm(signature, lastValidBlockHeight) {
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const s = value[0];
    if (s?.err) throw new Error("Transaction failed on-chain: " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return s;
    if (lastValidBlockHeight != null && !s) {
      const h = await connection.getBlockHeight("confirmed");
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

  if (!wallet) {
    status.textContent = "Connect your wallet first — opening wallet…";
    if (!(await connectWallet())) { status.textContent = "Wallet not connected. Install Phantom/Solflare, connect, then create."; return; }
  }

  btn.disabled = true;
  $("createResult").hidden = true;
  try {
    const payer = wallet.publicKey;
    const balance = await refreshBalance();
    if (balance != null && balance < 0.02 * LAMPORTS_PER_SOL) {
      status.innerHTML = `Devnet balance too low (${(balance / LAMPORTS_PER_SOL).toFixed(3)} SOL). ` +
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
    const lamports = await connection.getMinimumBalanceForRentExemption(mintLen + metadataLen);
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

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = payer;
    tx.partialSign(mintKeypair);

    status.textContent = "Approve the transaction in your wallet…";
    const signed = await wallet.provider.signTransaction(tx);
    status.textContent = "Sending to devnet…";
    const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
    status.textContent = "Confirming on devnet…";
    await pollConfirm(signature, lastValidBlockHeight);

    const created = {
      mint: mint.toBase58(), name, symbol, desc, image: imageDataUrl,
      creator: payer.toBase58(), createdAt: Date.now(),
      fee: feePct, supply,
    };
    saveLocalToken(created);
    tokens = [genesis, ...loadLocalTokens()];
    renderGrid();
    refreshBalance();

    status.textContent = "Token created on devnet 🎉";
    const res = $("createResult");
    res.hidden = false;
    res.innerHTML = `
      <div class="mint-box" style="margin-top:1rem">
        <span>$${esc(symbol)} mint (devnet)</span>
        <code>${esc(created.mint)}</code>
      </div>
      <div class="proof-links">
        <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://explorer.solana.com/address/${esc(created.mint)}?cluster=devnet">Mint on Explorer ↗</a>
        <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://explorer.solana.com/tx/${esc(signature)}?cluster=devnet">Transaction ↗</a>
      </div>`;
    toast(`$${symbol} is live on devnet 👑`);
    document.getElementById("tokens").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    const msg = String(err?.message || err);
    status.textContent = /reject|denied|cancel/i.test(msg)
      ? "Signature rejected in wallet — nothing was created, no SOL spent."
      : "Failed: " + msg;
    toast("Create failed — see message under the form.", 6000);
  } finally {
    btn.disabled = false;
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
