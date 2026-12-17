# RoyaltyMint Backend (Node.js API)

Real Node.js backend as **Vercel serverless functions** in `api/`.
CommonJS, **zero external dependencies** — only Node built-ins
(`crypto`, global `fetch`). The frontend (`index.html`, `css/`, `js/`)
is untouched; these endpoints are additive.

On-chain sources of truth (mirrored from `js/app.js` + `program/src/lib.rs`):

- Market (AMM) program, devnet: `EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9`
- Pool state: 128-byte account, magic `RMPOOL01`, layout
  `mint@8 creator@40 sol_reserve@72 token_reserve@80 virtual_sol@88 decimals@96 bump@97`
- Token-2022 program: `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`
- Mainnet: market program **not deployed yet** (after Colosseum).
  Pool-based endpoints return empty/`null` with an explicit note there.

## Endpoints

All responses are JSON: `{ ok: true, ... }` or
`{ ok: false, error: { code, message } }`. CORS enabled
(`CORS_ORIGIN` env, default `*`), `OPTIONS` handled, per-IP in-memory
rate limiting (60/min reads, 20/min auth, 30/min prepare), friendly
error messages (no raw RPC/stack leakage).

| Method & path | Description |
|---|---|
| `POST /api/auth/nonce` `{wallet}` | Random nonce + sign-in message, 5-min TTL. Only the SHA-256 hash of the nonce is stored. |
| `POST /api/auth/verify` `{wallet, nonce, signature}` | Real ed25519 verification (`crypto.verify`, SPKI DER from raw pubkey). Signature base58 or base64. Nonce is single-use (burned on first attempt → replay rejected). Returns HMAC session token (24 h). |
| `GET /api/tokens?network=devnet` | Global listing: all pool accounts of the market program + batched mint metadata (name/symbol/fee/supply), price, liquidity SOL, market cap SOL. |
| `GET /api/tokens/[mint]?network=devnet` | Mint detail: supply, decimals, authorities, transfer-fee config, metadata + pool (price/liquidity/mcap) if present. |
| `POST /api/tokens/prepare` `{wallet,name,symbol,supply,decimals,feeBps,uri?,description?,network?}` | Validates config (limits mirror the create form: name ≤32, symbol 2–8, decimals 0–9, fee 0–500 bps) and returns summary + rent estimate. **Never builds/signs a transaction** — frontend + wallet do that. |
| `GET /api/portfolio/[wallet]?network=devnet` | SOL balance + Token-2022 token accounts (amount, withheld, mint name/symbol/fee). |
| `GET /api/revenue/[wallet]?network=devnet` | Creator tokens (pool creator = wallet), withheld fee on each mint, `claimable` when wallet is withdraw authority. `withdrawn: null` — lifetime totals need the indexer/DB, not invented. |
| `GET /api/transactions/[wallet]?network=devnet&limit=20` | Latest signatures for the wallet (max 50). |
| `GET /api/analytics/overview?network=devnet` | Total global tokens/pools/creators, total liquidity SOL, trade volume parsed from `RM_TRADE` logs in the latest 50 market-program transactions (labelled sample; `null` if unreadable). |

`network` accepts `devnet` (default) or `mainnet`.

## Environment variables

| Var | Required | Purpose |
|---|---|---|
| `AUTH_SECRET` | **Yes, production** | HMAC secret for session tokens. Without it a random per-instance secret is used and labelled `secretSource: "ephemeral-per-instance"` in the verify response — tokens die on cold start and don't verify across instances. Set a long random value in Vercel env. |
| `SOLANA_DEVNET_RPC` | No | Override devnet RPC (default `https://api.devnet.solana.com`). Use a dedicated RPC in production — public RPC rate-limits (429). |
| `SOLANA_MAINNET_RPC` | No | Override mainnet RPC (default `https://api.mainnet-beta.solana.com`). |
| `CORS_ORIGIN` | No | Allowed CORS origin (default `*`). Pin to the site origin in production. |
| `DATABASE_URL` | Not yet | Only for the future Prisma indexer phase (below). Not read by current code. |

RPC calls time out after 9 s (same as the frontend).

## Run locally

No install step (no dependencies). Node ≥ 18 (global `fetch`).

```bash
# Option A: Vercel CLI (matches production routing incl. [mint]/[wallet])
npx vercel dev

# Option B: invoke handlers directly with mock req/res (what the
# backend test script does) — see api/_lib.js withApi() contract:
node -e "require('./api/tokens/index.js')({method:'GET',url:'/api/tokens?network=devnet',headers:{}},{setHeader(){},end(b){console.log(b)}})"
```

Deploy: push to the connected Git repo / `vercel deploy` — Vercel
auto-detects `api/*.js` as serverless functions. Files starting with
`_` (`api/_lib.js`, `api/auth/_auth.js`) are shared modules, not routes.
Static route `api/tokens/prepare.js` wins over dynamic
`api/tokens/[mint].js` in Vercel routing.

## Known limitations (honest)

1. **Nonce store is in-memory, per instance.** On Vercel, `/auth/nonce`
   and `/auth/verify` may hit different instances (or a cold start),
   and the nonce would not be found. Production auth needs the nonce
   store in Redis/Postgres. Same for the rate limiter (per instance,
   not a global limit). The session token itself is stateless HMAC and
   verifies anywhere `AUTH_SECRET` is set.
2. **No database/indexer yet.** `prisma/schema.prisma` is a blueprint
   (8 tables: users, tokens, token_config, transactions, fee_events,
   revenue_balances, claims, subscriptions, with unique constraints on
   natural keys — signature/mint/wallet+mint — so indexer replay is
   idempotent). Until it is live: lifetime withdrawn revenue is
   `null`, analytics volume is a bounded 50-transaction sample, and
   listing reads `getProgramAccounts` live from RPC.
3. **Public RPC limits.** `getProgramAccounts` + log parsing are fine
   at current scale (few pools) but will 429 under real traffic.
   Dedicated RPC + indexer + cache is the scaling path.
4. **Prepare is validation + estimate only** by design: no unsigned
   transaction is returned, so there is nothing to blind-sign. The
   frontend builds the exact Token-2022 transaction and the wallet
   shows it for approval.

## Next steps (indexer phase)

1. Provision Postgres (e.g. Neon/Supabase), set `DATABASE_URL`,
   `npx prisma migrate dev` from `prisma/schema.prisma`.
2. Indexer worker: tail market program signatures + mint accounts,
   upsert into the schema (unique constraints absorb replays).
3. Move nonce store + rate limiting to Redis (or Postgres table).
4. Point listing/analytics/revenue reads at the DB; keep RPC as
   fallback/verification.
5. Set `AUTH_SECRET`, dedicated RPC URLs, pin `CORS_ORIGIN`.
