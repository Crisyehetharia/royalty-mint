# RoyaltyMint 👑

**Creator tokens with royalties that can't be bypassed — by alifuru**

[![Website](https://img.shields.io/badge/Website-royalty--mint.vercel.app-22ff9a)](https://royalty-mint.vercel.app)
[![Docs](https://img.shields.io/badge/Docs-Technical%20Documentation-blue)](https://royalty-mint.vercel.app/docs.html)
[![Whitepaper](https://img.shields.io/badge/Whitepaper-Read-purple)](https://royalty-mint.vercel.app/whitepaper.html)
[![X](https://img.shields.io/badge/X-%40CrisyeHet93-black)](https://x.com/CrisyeHet93)

---

## 🎯 Overview

RoyaltyMint is a creator-token launchpad on Solana. Every token is a **Token-2022** mint whose transfer fee lives inside the token itself, enforced by Solana's official token program — so the creator royalty is withheld on **every** transfer and cannot be skipped by choosing a different venue. Tokens trade on RoyaltyMint's own bonding-curve market (devnet today), with real prices and candlesticks built from on-chain trade logs.

### Key Features

- **👑 Unbypassable royalties** — Token-2022 `TransferFee` extension; the creator sets 0–5% and is the fee authority
- **🏊 Bonding-curve market** — our own Solana program; pool per token, price moves with every real trade
- **📈 Real price candlesticks** — built from on-chain program logs via RPC, never invented data
- **🔀 Devnet / Mainnet toggle** — try everything free on devnet; launch for real on mainnet with explicit confirmation
- **🧩 Explore plugins** — fee calculator, portfolio viewer, token explorer, trade history, top holders (live RPC)
- **🤖 AI Agent Connector** — manifest + browser API; agents prepare unsigned transactions, your wallet signs. No private keys, ever

### How It Works

1. Creator connects a wallet (Phantom/Solflare) and launches a token in one signed transaction — mint, metadata, full supply
2. Creator opens a bonding-curve pool by depositing tokens + SOL
3. Anyone buys/sells against the curve; the creator fee is withheld by Token-2022 on every trade and every transfer
4. Creator harvests the withheld fees and withdraws them

Verified genesis proof (devnet): mint `BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59`, 1% fee — minted 1,000, transferred 100, receiver got 99, fee harvested back.

---

## 📚 Documentation

- **[Technical Docs](https://royalty-mint.vercel.app/docs.html)** — architecture, market program instructions, agent + plugin manifests
- **[Whitepaper](https://royalty-mint.vercel.app/whitepaper.html)** — deep dive into the unbypassable-royalty mechanism
- **[Blueprint (PDF)](https://royalty-mint.vercel.app/blueprint.html)** — *RoyaltyMint: Complete Web3 Product, UI/UX & Technical Blueprint*, the development guide for this project (product concept, UI/UX, design system, architecture, database, API, security, monetization, 12-week roadmap). The blueprint lives in this repository as [`blueprint.html`](blueprint.html) (the verified 23-page PDF embedded for in-browser reading and download) and is part of the project, not a separate document.
- **[Website](https://royalty-mint.vercel.app)** — product overview, live tokens, launch & trading
- **[Comparison Tool](https://royalty-mint.vercel.app/compare.html)** — marketplace royalty (bypassable, can be 0%) vs Token-2022 fee (automatic), plus launch costs

---

## 🏗️ Architecture

### Core

- **Web app** — HTML/CSS/JS trading-terminal UI (blueprint design system), talks to the RoyaltyMint Node.js API and the user's wallet. No custody, no private keys
- **Backend API** — Node.js Vercel serverless functions in [`api/`](api/): wallet auth (nonce + ed25519 verify), tokens, portfolio, revenue, transactions, analytics — live on-chain data, see [`docs/backend.md`](docs/backend.md). PostgreSQL/Prisma schema in [`prisma/schema.prisma`](prisma/schema.prisma) is ready to provision; the database itself is not live yet
- **Token** — Token-2022 mint with `TransferFee` + `MetadataPointer`/`TokenMetadata`, 6 decimals
- **Market program** — native Rust bonding-curve AMM on devnet: `EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9` (source in `program/`)

### Tools

- **AI Agent Connector** — [`agent-manifest.json`](agent-manifest.json) + `window.RoyaltyMintAgent` browser API
- **Plugins** — built-in RPC plugins + community plugin manifest (`name`, `description`, `url`), stored in the user's browser

---

## 🛣️ Roadmap

| # | Milestone | Status |
|---|-----------|--------|
| 1 | Token-2022 mint + unbypassable fee, devnet/mainnet toggle | ✅ Done |
| 2 | Bonding-curve market + real price & candlesticks (devnet) | ✅ Done |
| 3 | Explore plugins + AI Agent Connector | ✅ Done |
| 4 | Documentation, Whitepaper & Comparison Tool | ✅ Done |
| 5 | Community: Discord + Telegram (links coming from the founder) | 📋 Planned |
| 6 | Indexer database + IPFS image upload (global listing already live via on-chain pools) | 📋 Planned |
| 7 | Independent security audit of the market program | 📋 Planned |
| 8 | Colosseum Eternal sprint — start by 20 Mar 2027, weekly progress videos | 📋 Planned |
| 9 | Mainnet market — AMM program deployment funded by proven traction / award, after Colosseum, not before | 📋 Planned |

---

## 👥 Community

- **X** — [@CrisyeHet93](https://x.com/CrisyeHet93) (founder)
- **Discord** — @elcriscuy (community server link coming)
- **Telegram** — link coming from the founder

---

## 🤝 Contributing

Issues and pull requests are welcome. Please keep the project's core rule intact: **real data only** — no invented prices, volumes, users or claims, in code or docs. Anything not yet shipped must be labelled as planned.

### For Developers

- Read the [technical documentation](https://royalty-mint.vercel.app/docs.html)
- Integrate via the [agent manifest](agent-manifest.json) or `window.RoyaltyMintAgent`
- Build a community plugin with the documented manifest format

---

## 🔐 Security

- The market program is **unaudited** and runs on devnet first; an independent audit is planned before mainnet value flows through it
- RoyaltyMint never holds private keys or user funds; every transaction is signed by the user's own wallet
- AI agents only prepare **unsigned** transactions, gated by a locally generated, revocable agent key
- Found a vulnerability? Contact the founder on X [@CrisyeHet93](https://x.com/CrisyeHet93) or Discord @elcriscuy

---

## 📄 License

MIT — see the repository. Token launches and trades are your own responsibility; nothing here is financial advice.

---

## 🌐 Links

- **Website**: [royalty-mint.vercel.app](https://royalty-mint.vercel.app)
- **Docs**: [royalty-mint.vercel.app/docs.html](https://royalty-mint.vercel.app/docs.html)
- **Whitepaper**: [royalty-mint.vercel.app/whitepaper.html](https://royalty-mint.vercel.app/whitepaper.html)
- **Blueprint (PDF)**: [royalty-mint.vercel.app/blueprint.html](https://royalty-mint.vercel.app/blueprint.html)
- **Comparison Tool**: [royalty-mint.vercel.app/compare.html](https://royalty-mint.vercel.app/compare.html)
- **X**: [@CrisyeHet93](https://x.com/CrisyeHet93)
- **Discord**: @elcriscuy

---

**Royalties that can't be bypassed** 👑

Made by **alifuru**
