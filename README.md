# RoyaltyMint — Creator Token Launchpad (demo)

**by alifuru** · Concept demo for Colosseum Eternal.

Launchpad for Solana **Token-2022** creator tokens whose transfer fee
(royalty) is enforced by the token itself — it cannot be bypassed by any
marketplace or wallet-to-wallet transfer.

## Status

- ✅ Static demo UI (this folder): hero, trending grid (demo data), create
  form with image-upload preview + fee slider + live preview, token detail
  modal with fee simulator, devnet proof section.
- ✅ Foundation proven on devnet: TransferFee mint
  `BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59`
  (mint 1,000 → transfer 100 → 99 arrived → harvest 1).
  Code: https://github.com/Crisyehetharia/token2022-example
- ⏳ Backend (to clean up / build on Vercel): wallet adapter, real mint
  creation with TransferFee + metadata, image upload to IPFS/Arweave,
  token registry API, fee harvest dashboard.

## Structure (backend-friendly)

```
creator-launchpad/
├── index.html        # page markup
├── css/style.css     # all styling
├── js/data.js        # DEMO token listings — replace with API fetch
├── js/app.js         # UI logic; backend hooks marked TODO(backend)
└── vercel.json       # static deploy config
```

## Deploy to Vercel

Static site — no build step.

1. Push this folder to a GitHub repo.
2. Vercel → Add New Project → import the repo.
3. Framework preset: **Other**. Build command: none. Output: root.
4. Deploy.

Or from CLI: `npx vercel` inside this folder.

## Business model (concept)

- Token creation fee (one-time, in SOL).
- Small platform share of the creator transfer fee (e.g. 0.1%),
  configured at mint creation.
- Premium creator pages / analytics.

## Notes

- All listed tokens are fictional demo data. No real trading, no real
  wallet connection, no transactions are sent from this demo.
- Original branding/theme; not affiliated with pump.fun or FOMO.
