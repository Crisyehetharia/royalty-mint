# RoyaltyMint — Creator Token Launchpad (live on devnet + mainnet)

**by alifuru** · https://royalty-mint.vercel.app

Launchpad token kreator di atas **Solana Token-2022**: fee royalti nempel di
tokennya sendiri (ekstensi `TransferFee`), ditegakkan program token resmi
Solana — tidak bisa dibypass marketplace mana pun.

## Status: LIVE di devnet + mainnet

Saklar jaringan **Devnet | Mainnet** di header, default **Devnet** setiap
kunjungan: pengguna tanpa SOL asli bisa uji coba gratis di devnet, yang
siap beralih ke mainnet. Ganti jaringan mengganti RPC, saldo wallet, label,
link Explorer, dan daftar token (localStorage terpisah per jaringan).

- ✅ **Connect Wallet nyata** — Phantom / Solflare, alamat + saldo SOL sesuai
  jaringan terpilih, disconnect, silent reconnect bila wallet sudah percaya
  situs ini. Pengguna diingatkan menyamakan jaringan di wallet-nya.
- ✅ **Create token nyata** di jaringan terpilih — satu transaksi
  ditandatangani wallet pengguna: mint Token-2022 (`TransferFeeConfig` +
  `MetadataPointer` + TokenMetadata on-chain: nama, simbol, URI, deskripsi),
  ATA, dan seluruh supply awal ke wallet pembuat. Mint authority = wallet
  pembuat.
- ⚠️ **Mainnet = SOL asli ±0,02–0,05, token permanen** — peringatan biaya +
  permanen tampil sebelum tanda tangan dan wajib centang konfirmasi eksplisit
  di UI. Saldo mainnet kurang → diarahkan top-up atau kembali ke devnet.
- ✅ **Listing jujur** — mint genesis devnet
  `BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59` (hanya tampil di devnet) +
  token yang dibuat dari browser ini per jaringan; supply & fee dibaca live
  dari RPC jaringan terpilih. Belum ada indexer/backend global.
- ⏳ Berikutnya: upload gambar IPFS/Arweave, indexer listing global,
  liquidity pool DEX, harvest fee dari UI.

Butuh SOL devnet gratis: https://faucet.solana.com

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
