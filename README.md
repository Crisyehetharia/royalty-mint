# RoyaltyMint — Creator Token Launchpad (live on devnet)

**by alifuru** · https://royalty-mint.vercel.app

Launchpad token kreator di atas **Solana Token-2022**: fee royalti nempel di
tokennya sendiri (ekstensi `TransferFee`), ditegakkan program token resmi
Solana — tidak bisa dibypass marketplace mana pun.

## Status: LIVE di devnet

- ✅ **Connect Wallet nyata** — Phantom / Solflare, alamat + saldo SOL devnet,
  disconnect, silent reconnect bila wallet sudah percaya situs ini.
- ✅ **Create token nyata di devnet** — satu transaksi ditandatangani wallet
  pengguna: mint Token-2022 (`TransferFeeConfig` + `MetadataPointer` +
  TokenMetadata on-chain: nama, simbol, URI, deskripsi), ATA, dan seluruh
  supply awal ke wallet pembuat. Mint authority = wallet pembuat.
- ✅ **Listing jujur** — mint genesis
  `BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59` + token yang dibuat dari
  browser ini (localStorage); supply & fee dibaca live dari RPC devnet.
  Belum ada indexer/backend global.
- ⏳ Berikutnya: upload gambar IPFS/Arweave, indexer listing global,
  liquidity pool DEX, harvest fee dari UI.

Devnet saja — token & SOL di sini tidak bernilai nyata. Butuh SOL devnet:
https://faucet.solana.com

## Struktur

```
index.html      # halaman + importmap CDN (versi terpin)
css/style.css   # tema gelap neon
js/app.js       # wallet, listing on-chain, create mint (ES module)
js/data.js      # catatan listing (tanpa data demo)
vercel.json     # konfigurasi deploy statis
```

Library via CDN ESM terpin: `@solana/web3.js@1.98.0`,
`@solana/spl-token@0.4.9`, `@solana/spl-token-metadata@0.1.6` (esm.sh).
Tanpa backend, tanpa kunci rahasia — semua transaksi ditandatangani
wallet pengguna.

## Deploy

Repo `Crisyehetharia/royalty-mint` terhubung ke Vercel (tim alifuru);
push ke `main` = auto-deploy. Preset Other, tanpa build command.
