// RoyaltyMint demo logic — UI only. No wallet, no transactions, no backend.
// Backend integration points are marked TODO(backend) for cleanup on Vercel.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => n.toLocaleString("en-US");
  const tokens = window.DEMO_TOKENS || []; // TODO(backend): fetch from API

  /* ---------- toast ---------- */
  let toastTimer;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3200);
  }

  /* ---------- ticker ---------- */
  const tickerHTML = tokens
    .map((t) => `<span>$${t.symbol} <b>${t.fee.toFixed(1)}% creator fee</b> · vol $${fmt(t.volume)}</span>`)
    .join("");
  $("tickerTrack").innerHTML = tickerHTML + tickerHTML; // duplicated for loop

  /* ---------- token grid ---------- */
  function cardHTML(t, i) {
    return `
    <article class="token-card" data-idx="${i}" tabindex="0" role="button"
             aria-label="View ${t.name} details">
      <div class="token-top">
        <div class="token-img" style="background:${t.color}">${t.emoji}</div>
        <div>
          <div class="token-name">${t.name}</div>
          <div class="token-symbol">$${t.symbol} · ${t.creator}</div>
        </div>
      </div>
      <p class="token-desc">${t.desc}</p>
      <div class="token-meta">
        <span>Creator fee</span><strong><span class="fee-pill">${t.fee.toFixed(1)}%</span></strong>
        <span>Holders</span><strong>${fmt(t.holders)}</strong>
        <span>Volume (demo)</span><strong>$${fmt(t.volume)}</strong>
      </div>
      <div class="progress"><i style="width:${t.progress}%"></i></div>
      <div class="progress-label">${t.progress}% to liquidity-pool goal (demo)</div>
    </article>`;
  }

  function renderGrid() {
    const q = $("searchInput").value.trim().toLowerCase();
    const sort = $("sortSelect").value;
    let list = tokens
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => !q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q));
    list.sort((a, b) => b.t[sort] - a.t[sort]);
    $("tokenGrid").innerHTML = list.map(({ t, i }) => cardHTML(t, i)).join("");
    $("emptyState").hidden = list.length > 0;
    $("statTokens").textContent = tokens.length;
  }
  $("searchInput").addEventListener("input", renderGrid);
  $("sortSelect").addEventListener("change", renderGrid);
  renderGrid();

  /* ---------- detail modal ---------- */
  function openModal(t) {
    const earned = Math.round((t.volume * t.fee) / 100);
    $("modalContent").innerHTML = `
      <div class="token-top">
        <div class="token-img" style="background:${t.color};width:64px;height:64px;font-size:2.1rem">${t.emoji}</div>
        <div>
          <div class="token-name" id="modalTitle" style="font-size:1.4rem">${t.name}</div>
          <div class="token-symbol">$${t.symbol} · by ${t.creator}</div>
        </div>
      </div>
      <p class="token-desc" style="min-height:0;margin:.6rem 0 1rem">${t.desc}</p>
      <ul class="preview-list">
        <li><span>Creator fee (unbypassable)</span><strong>${t.fee.toFixed(1)}% per transfer</strong></li>
        <li><span>Holders</span><strong>${fmt(t.holders)}</strong></li>
        <li><span>Volume (demo)</span><strong>$${fmt(t.volume)}</strong></li>
        <li><span>Creator earned (demo est.)</span><strong>$${fmt(earned)}</strong></li>
        <li><span>Standard</span><strong>Token-2022 TransferFee</strong></li>
      </ul>
      <div class="fee-sim">
        <h4>Fee simulator</h4>
        <label>Transfer <input type="number" id="mSimAmount" value="1000" min="0"> $${t.symbol}</label>
        <p id="mSimResult"></p>
      </div>
      <button class="btn btn-primary btn-block" id="mTradeBtn" style="margin-top:1rem">Trade $${t.symbol} (demo)</button>
      <p class="hint center" style="margin-top:.6rem">Demo listing. Real trading needs a DEX liquidity pool.</p>`;
    $("modalBackdrop").hidden = false;

    const sim = () => {
      const amt = Math.max(0, Number($("mSimAmount").value) || 0);
      const fee = (amt * t.fee) / 100;
      $("mSimResult").innerHTML =
        `Receiver gets <strong>${fmt(Math.round(amt - fee))}</strong> · ` +
        `Creator earns <strong>${fmt(Math.round(fee))}</strong> automatically.`;
    };
    $("mSimAmount").addEventListener("input", sim);
    sim();
    $("mTradeBtn").addEventListener("click", () =>
      toast("Demo only — no real trading here yet 🚀"));
  }
  function closeModal() { $("modalBackdrop").hidden = true; }
  $("tokenGrid").addEventListener("click", (e) => {
    const card = e.target.closest(".token-card");
    if (card) openModal(tokens[Number(card.dataset.idx)]);
  });
  $("tokenGrid").addEventListener("keydown", (e) => {
    const card = e.target.closest(".token-card");
    if (card && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      openModal(tokens[Number(card.dataset.idx)]);
    }
  });
  $("modalClose").addEventListener("click", closeModal);
  $("modalBackdrop").addEventListener("click", (e) => {
    if (e.target === $("modalBackdrop")) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModal();
  });

  /* ---------- connect wallet (dummy) ---------- */
  let connected = false;
  $("connectBtn").addEventListener("click", () => {
    // TODO(backend): replace with Solana wallet adapter (Phantom/Solflare).
    connected = !connected;
    $("connectBtn").textContent = connected ? "👛 Demo…x7f3 (demo)" : "Connect Wallet";
    toast(connected ? "Demo wallet connected — no real wallet used" : "Demo wallet disconnected");
  });

  /* ---------- create form + live preview ---------- */
  const fields = ["fName", "fSymbol", "fDesc", "fFee", "fSupply"];
  function updatePreview() {
    const name = $("fName").value.trim() || "Your Token";
    const symbol = ($("fSymbol").value.trim() || "SYMBOL").toUpperCase();
    const fee = Number($("fFee").value);
    const supply = Math.max(0, Number($("fSupply").value) || 0);
    $("feeValue").textContent = fee.toFixed(1) + "%";
    $("pName").textContent = name;
    $("pSymbol").textContent = "$" + symbol;
    $("pDesc").textContent = $("fDesc").value.trim() || "Your community description will appear here.";
    $("pFee").textContent = fee.toFixed(1) + "% per transfer";
    $("pSupply").textContent = fmt(supply);

    const amt = Math.max(0, Number($("simAmount").value) || 0);
    const cut = (amt * fee) / 100;
    $("simResult").innerHTML =
      `Receiver gets <strong>${fmt(Math.round(amt - cut))}</strong> · ` +
      `You earn <strong>${fmt(Math.round(cut))}</strong> automatically.`;
  }
  fields.forEach((id) => $(id).addEventListener("input", updatePreview));
  $("simAmount").addEventListener("input", updatePreview);

  $("fImage").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { $("pImage").src = reader.result; };
    reader.readAsDataURL(file); // TODO(backend): upload to IPFS/Arweave, store URI in mint metadata
  });
  updatePreview();

  $("createForm").addEventListener("submit", (e) => {
    e.preventDefault();
    // TODO(backend): create Token-2022 mint with TransferFee + metadata via wallet signature.
    toast("Demo preview ready 👑 Real launch comes with the backend — no token created, no SOL spent.");
    document.querySelector(".preview").scrollIntoView({ behavior: "smooth", block: "center" });
  });

  /* ---------- copy mint ---------- */
  $("copyMint").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("mintAddress").textContent.trim());
      toast("Devnet mint address copied ✅");
    } catch {
      toast("Copy failed — select the address manually");
    }
  });
})();
