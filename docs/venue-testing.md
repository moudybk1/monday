# Menguji venue baru (Hyperliquid, Paradex, Aster, dYdX, Lighter, GMX)

Flume membuka enam venue; Hyperliquid adalah venue default dan akun house. Perpl sudah dihapus sejak 17 Des 2026 karena sedang wind down: data akun Perpl lama tidak dibaca lagi, posisi yang tersisa ditutup langsung di situs Perpl. Setiap venue adalah akun terpisah dengan key, policy, plan dan hasilnya sendiri; venue yang tampil di halaman dipilih dari nama venue di bawah nama market, atau dari menu **Venue** di halaman Connect kalau akun di venue itu belum dibuka. edgeX ditahan sampai ada konfirmasi tertulis soal izin signer key-nya, dan Drift tidak ada (tutup 31 Des 2026).

Ada tiga tingkat uji. Kerjakan berurutan: tingkat 1 tanpa key sama sekali, tingkat 2 dan 3 butuh akun testnet.

| | Tingkat 1: paper | Tingkat 2: smoke testnet | Tingkat 3: app di testnet |
|---|---|---|---|
| Yang diuji | Data pasar asli, UI, semua mode dengan order simulasi | Signing, place, amend, cancel di testnet venue | Alur lengkap di web dengan key testnet |
| Butuh key | Tidak | Ya (testnet) | Ya (testnet) |
| Uang sungguhan | Tidak | Tidak | Tidak |

## Tingkat 1: paper trading dengan data asli

1. Di `.env`: `VENUE=paper`, `NETWORK=mainnet`, dan tambahkan
   `VENUES=paradex,aster,dydx,lighter,gmx` (Hyperliquid selalu terbuka)
   (preview server di Claude sudah memakai daftar ini lewat `.claude/launch.json`).
2. Jalankan server dan web seperti biasa. Log server harus menampilkan satu baris `"event":"open"` per venue.
3. Di web: masuk (demo account boleh), pilih venue dari menu **Venue**, klik **Open a Paper Account on …**.
4. Yang dicek di tiap venue:
   - Trade tab: chart berlabel nama venue, order book, volume 24 jam dan open interest sesuai venue itu.
   - Order market kecil lalu Close: posisi muncul lalu kembali nol.
   - Market Maker (kecuali GMX): Setup policy, Start, quote muncul, Kill.
   - Agentic Trade dan TWAP: buat plan kecil, lihat fill-nya.
   - TWAP yang mulai nanti: di Start pilih **At a Time** atau **At a Price**. Sebelum mulai tidak boleh ada order di venue.
   - TWAP Exit: dari posisi di Trade tab, atau **Exit** di baris TWAP pada Plans. Ordernya hanya mengurangi posisi; di testnet pastikan order maker-nya diterima sebagai post-only sekaligus reduce-only.
   - GMX: Market Maker tidak muncul di menu mode (GMX tidak punya order book).
   - Delta Neutral: dari venue mana pun (kecuali GMX dan edgeX), pilih venue lain untuk kaki hedge di langkah pertama. Akun di venue hedge dibuka dari halaman Venues atau langsung di langkah Hedge. Market kaki hedge tidak bisa dipakai Market Maker atau plan lain di akun hedge selama pair berjalan. Pair baru masuk kalau funding saat ini dan rata-rata 24 jam sama-sama mencapai Enter At, dan order book kedua venue cukup tebal untuk satu chunk; supaya cepat terlihat masuk, pilih market dengan 24h Avg tinggi. Di Paradex (22 Des 2026) hampir semua market ditandai "book too thin".

Semua ini sudah dicoba pada 17 Des 2026 di keenam venue (lihat "Status uji" di bawah).

## Tingkat 2: smoke test per venue di testnet

Setiap adapter punya `smoke.ts`. Tanpa key ia hanya membaca data publik; dengan `TESTNET=1` dan key testnet ia memasang satu order post-only jauh dari harga pasar, mengubahnya, membatalkannya, lalu selesai. **Tidak pernah ada order di mainnet.**

Jalankan dari `apps/server`:

```bash
TESTNET=1 HL_TEST_MASTER=0x… HL_TEST_AGENT_KEY=0x… npx tsx src/venue/hyperliquid/smoke.ts
TESTNET=1 PARADEX_TEST_ACCOUNT=0x… PARADEX_TEST_SUBKEY=0x… npx tsx src/venue/paradex/smoke.ts
TESTNET=1 ASTER_TEST_USER=0x… ASTER_TEST_AGENT_KEY=0x… npx tsx src/venue/aster/smoke.ts
TESTNET=1 DYDX_TEST_ADDRESS=dydx1… DYDX_TEST_AUTHENTICATOR_ID=… DYDX_TEST_KEY=… npx tsx src/venue/dydx/smoke.ts
TESTNET=1 LIGHTER_SIGNER_WASM=/path/lighter-signer.wasm LIGHTER_TEST_ACCOUNT_INDEX=… LIGHTER_TEST_API_KEY_INDEX=… LIGHTER_TEST_API_KEY=… npx tsx src/venue/lighter/smoke.ts
TESTNET=1 GMX_TEST_ACCOUNT=0x… GMX_TEST_SUBACCOUNT_KEY=0x… npx tsx src/venue/gmx/smoke.ts
```

### Cara membuat key testnet

Semua key di bawah hanya bisa trading, tidak bisa withdraw. Flume menolak key yang bisa memindahkan dana.

- **Hyperliquid**: akun harus pernah deposit di mainnet. Ambil 1.000 USDC testnet di `app.hyperliquid-testnet.xyz/drip`. Di `app.hyperliquid-testnet.xyz` buka More → API, buat dan otorisasi API wallet. Pakai alamat akun (`master`) dan private key API wallet.
- **Paradex**: hubungkan wallet di `app.testnet.paradex.trade` (akun testnet baru langsung dapat USDC). Salin alamat akun Paradex, lalu Key Management → Subkeys → Add New Key, salin private key-nya (hanya tampil sekali). Jangan pakai key utama akun.
- **Aster**: deposit dana testnet dulu (Aster menolak request bertanda tangan tanpa deposit). Di `www.asterdex-testnet.com/en/api-wallet` buat API wallet dengan perps trading **on**, withdraw **off**, dan masa berlaku.
- **dYdX**: di app testnet dYdX, hubungkan wallet dan ambil dana faucet (minimal ekuitas $20), lalu More → API Trading Keys → Generate. Simpan private key dan authenticator ID. Catatan: dari jaringan internet di mesin ini, indexer testnet dYdX diblokir (sertifikat TLS dicegat oleh `*.ioh.co.id`); jalankan dari jaringan lain atau set `DYDX_INDEXER_URL` dan `DYDX_WS_URL`.
- **Lighter**: butuh signer resmi Lighter yang kamu build sendiri dari source resmi Lighter, langkahnya ada di `apps/server/src/venue/lighter/README.md`, lalu set `LIGHTER_SIGNER_WASM`. Buka `testnet.app.lighter.xyz` dengan wallet Sepolia, ambil USDC dari faucet dan deposit, daftarkan API key (index 4–254), lalu batasi dengan `setApiKeyRestrictions` ke market testnet (ETH 4095, BTC 4096, SOL 4097). Key tanpa whitelist market ditolak karena key Lighter biasa bisa withdraw.
- **GMX** (Arbitrum Sepolia): buat private key baru untuk subaccount, isi wallet utama dengan ETH dan USDC.SG Arbitrum Sepolia, lalu approve subaccount itu dari wallet utama. Smoke script bisa melakukan approve ini kalau diberi `GMX_TEST_MAIN_KEY` (khusus testnet). Set `GMX_RPC_URL` kalau RPC publik lambat.

## Tingkat 3: mode Testnet di app

Server paper bisa menjalankan Testnet di sampingnya. Di header app ada pilihan **Paper | Testnet**: Paper memakai harga asli mainnet dengan order simulasi, Testnet mengirim order sungguhan ke testnet tiap venue Setiap mode punya akun, key, policy, plan, dan hasil sendiri per venue; key testnet tidak pernah dipakai di paper.

1. Di `.env` server paper (`VENUE=paper`): `TESTNET_MODE=yes`, `MONDAY_MASTER_KEY` (wajib, untuk mengenkripsi key testnet) dan `VENUES=…` seperti di atas. Server live (`VENUE=live`) menolak boot kalau `TESTNET_MODE` diset: dana sungguhan selalu di server sendiri.
2. Jalankan server. Venue testnet dibuka di latar belakang; yang gagal (mis. dYdX yang DNS-nya diblokir provider) dicoba ulang tiap menit dan tidak menahan server.
3. Di app: klik **Testnet**, pilih venue, isi form key testnet. Link di form mengarah ke app testnet venue itu.
4. Uji alur yang sama dengan tingkat 1, sekarang dengan order sungguhan di testnet.

Market di testnet lebih sedikit (17 Des 2026): Hyperliquid 9, Paradex 5, Aster 4, Lighter 3, GMX 2. Delta Neutral di testnet butuh key testnet di dua venue.

## Status uji (17 Des 2026)

- Unit test: 408 lulus (`npm test`), typecheck bersih (`npm run typecheck`). Jumlahnya turun dari 413 karena test adapter Perpl ikut dihapus.
- Delta Neutral Hyperliquid–Paradex di paper: masuk 4 chunk, kedua kaki seimbang, band terpasang sebagai stop, lalu ditutup dengan kedua kaki kembali ke nol.
- Smoke publik mainnet dan testnet: lulus di keenam venue.
- Paper dengan data mainnet asli: buka akun, order market, posisi, close, berhasil di keenam venue. Market Maker di Hyperliquid quoting dan kena fill, lalu Kill. TWAP di Paradex berjalan. GMX menolak Market Maker.
- **Belum pernah dijalankan dengan key sungguhan** (tingkat 2 dan 3): order yang ditandatangani, amend, cancel, stream akun, dan pengecekan izin key terhadap jawaban asli venue.

## Batasan yang perlu diketahui

- Market yang bisa di-trade: 11 simbol Flume. dYdX: 8 (MON, LIT, VVV sedang settlement).
- Order minimum: Hyperliquid, Paradex, Lighter $10; Aster $5. Quote Market Maker yang lebih kecil tidak dipasang.
- Stop loss TWAP dipasang dengan ukuran penuh sejak isian pertama, jadi sempat lebih besar dari posisinya. Dokumentasi Lighter dan dYdX mengizinkannya (dipotong ke ukuran posisi saat kena), tapi **belum dicoba di testnet**: pasang TWAP, lalu cek stop-nya diterima dan menutup persis posisinya.
- Isian yang terjadi saat server mati dibaca ulang dari riwayat venue waktu server menyala lagi. Ini **belum dicoba di testnet**, dan di Lighter bentuk jawabannya baru dari dokumentasi (`GET /api/v1/trades`): pasang TWAP, matikan server sebelum satu irisannya terisi atau stop-nya kena, nyalakan lagi, lalu cek isiannya tercatat, stop-nya terpasang, dan irisan itu tidak dibeli dua kali.
- Run Market Maker yang berakhir sendiri (waktu, volume, take profit) hanya membatalkan quote dan menutup posisi Market Maker. Plan, order manual dan kaki hedge tetap jalan; hanya Kill yang menutup semuanya.
- Leverage per order diabaikan di Paradex, Lighter dan dYdX (diatur per market di akun venue, atau cross margin).
- dYdX: quote hidup ±25 detik dan diperbarui terus; akun kecil sebaiknya quote sedikit market (batas order bergantung pada kolateral). Pengguna AS dan Kanada dilarang; geo-blocking adalah keputusan operator.
- Lighter: akun Standard dibatasi 60 request per menit; Market Maker realistisnya butuh akun Plus atau Advanced.
- GMX: eksekusi lewat keeper, tidak dijamin; subaccount punya jatah aksi, Flume berhenti membuka posisi saat sisa 5 aksi (disimpan untuk menutup).
- Policy on-chain di Monad hanya untuk akun Hyperliquid (venue default) di mode server.
- Server yang mati lebih dari satu jam tidak melanjutkan sendiri: Market Maker berhenti, TWAP dijeda (lanjutkan dengan Resume), sesi Agentic Trade dan pair Delta Neutral tidak menambah posisi, dan Kill yang belum selesai hanya membatalkan order Flume. Posisi yang dipegang plan tetap dijaga stop-nya.
- Pindah antara paper dan dana sungguhan di server yang sama: selesaikan atau hentikan dulu semua yang berjalan di mode dana sungguhan (server lain menolak boot selama masih ada, kecuali `LEAVE_REAL_FUNDS=yes`), lalu ganti `SESSION_SECRET`. Semua orang login ulang, dan tab lama ditolak sampai dimuat ulang.
- Batas `CAP_INVENTORY_USD` di tab Trade menghitung posisi, order yang masih terpasang, dan order yang sedang dikirim di sisi yang sama. Order yang baru saja terisi bisa terhitung dua kali selama lima detik.
- Kill di akun yang memegang kaki hedge menutup semua posisi di akun itu, termasuk kaki hedge, dan mengakhiri pair-nya di venue lain: kaki satunya ikut ditutup, dan pair yang masih menunggu atau masih masuk tidak membuka apa-apa lagi. Untuk menutup pair, pakai Close di venue pair-nya.
- Kalau venue hedge tidak bisa dihubungi lebih dari 15 detik, bagian kaki sendiri yang belum punya hedge langsung ditutup. Pair yang sudah seimbang tetap terbuka; Close, loss limit dan band tetap menutup kaki sendiri, lalu kaki hedge ditutup begitu venue-nya kembali (ada alert berisi ukurannya).
- Order hedge yang jawabannya hilang atau isiannya belum terlihat tidak dikirim ulang sebelum riwayat isian venue dibaca: sekitar 10 detik, atau 40 detik kalau jawabannya hilang. Ini **belum dicoba di testnet**: jalankan pair kecil di dua venue, putuskan jaringan server saat satu chunk sedang di-hedge, sambungkan lagi, lalu cek kedua kaki sama besar dan hedge itu tidak terkirim dua kali.

## Fitur baru (18 Des 2026): cara mencobanya di paper

Semua fitur di bawah sudah dicoba lewat API di mode paper dengan data mainnet asli. Tampilannya di web dibangun terpisah; cek bagian web setelah server dan web dijalankan ulang.

- **Semua market venue.** Setiap venue sekarang menyediakan semua market perp yang ia listing: total 1.175 (Hyperliquid 178, Paradex 76, Aster 548, dYdX 47, Lighter 216, GMX 110). Daftarnya ada di `GET /api/markets`. Order book market di luar 11 market utama baru live setelah market itu dipakai atau dilihat (`POST /api/view`), dan mati lagi 10 menit kemudian.
- **Beberapa akun per venue.** Di Account → Venues ada tombol "Add Another … Account" untuk akun kedua atau subaccount. Akun yang tampil dipilih dari menu Venue di header. Riwayat key ada di Account → Settings, dan ringkasan semua akun di Account → Portfolio.
- **Tipe order manual** (Trade tab):
  - Stop-limit: Stop dengan harga limit.
  - Trailing stop: reduce-only, jarak 0,1–20%.
  - Iceberg: limit besar yang ditampilkan sepotong demi sepotong.
  - TIF: Post, GTC, IOC, FOK, GTD.
  - Limit atau Stop bisa membawa TP/SL, yang dipasang setelah entry-nya terisi.
- **Mengubah order** (`POST /api/manual/orders/amend`): harga, ukuran, atau trigger diubah di tempat kalau venue bisa. Kalau tidak bisa, order dibatalkan lalu sisa yang belum terisi dipasang ulang.
- **Batch cancel:** `POST /api/manual/orders/cancel` dengan `keys`.
- **Plan:**
  - Pause/Resume untuk TWAP dan Agentic Trade.
  - Edit TWAP yang sedang jalan: limit, durasi (hanya diperpanjang), ukuran, SL/TP.
  - "Run again" dan "Run remaining" untuk plan yang sudah selesai.
- **Algo TWAP:**
  - Preset: TWAP, VWAP, Impact Minimization, POV, Target Time, Iceberg, Aggressive Maker/Taker, Passive Maker.
  - Pengaturan lanjutan: passiveness, discretion, strict duration, limit dalam bps dari harga arrival, dan kondisi mulai (harga, funding, spread).
  - Exit: trailing exit dan TP bertingkat.
- **SOR** (`GET /api/route`, `POST /api/route/order`): membandingkan harga ditambah fee di semua akunmu, lalu memecah order market ke venue yang termurah.
- **Multi-leg** (`POST /api/multileg`): 2–4 kaki dikirim bersamaan. Kaki yang terisi lebih banyak dari yang lain di luar toleransi dipotong supaya eksposurnya tetap seimbang.

Belum dicoba dengan key sungguhan: amend, GTC, dan stop-limit di adapter tiap venue. Smoke testnet tiap adapter sudah punya langkah untuk ketiganya (`TESTNET=1` dengan key testnet).

## Bot suite (18 Des 2026): cara mencobanya di paper

Semua di bawah sudah lulus unit test. Tampilan web-nya ada di form setup masing-masing.

- **Market Maker, 4 mode baru** (`refMode` di policy):
  - Anchor: quote di sekitar harga fill terakhir selama memegang posisi.
  - RGrid: quote di sekitar harga entry rata-rata.
  - DGrid: spread melebar saat volatilitas jangka pendek di atas jangka panjang (rasio ≥ 1,25, kembali di ≤ 1,15, maksimal 50 bps).
  - Signal: condong melawan RSI 1 menit.
  - Kontrol baru: directional bias (±20 bps), target posisi bersih ($), soft reset (bps, Anchor/RGrid), dan jam quoting (UTC, per hari). Di luar jam quoting, quote ditarik dan posisi yang tersisa hanya dikeluarkan.
  - Cleanup saat run berakhir (take profit, waktu, atau target volume): "market" langsung menutup posisi; "passive" mengeluarkan posisi dengan quote reduce-only selama `cleanupMin` menit (default 10), lalu sisanya ditutup market. Pilihan ini belum disimpan di database: setelah server restart, run yang sedang berjalan kembali ke "market".
- **Delta Neutral:**
  - Mode masuk "Now": kedua kaki masuk langsung tanpa menunggu funding, dipegang sampai waktu habis, batas rugi, atau ditutup.
  - Entry bisa disebar selama N menit.
  - Preset stop loss 50/75/90%.
  - Riwayat carry (funding per jam).
- **Liquidity Bot** (jenis plan baru, tidak ada di GMX):
  - Levels: satu order per sisi di tiap kedalaman (%), diisi ulang sejumlah `refills` per siklus.
  - Grid: tangga order tiap `stepBps`, 1–10 per sisi, lean 0–4, jitter 0–10%.
  - Batas eksposur; mulai `shedAtPct` dari batas (default 80%), posisi dikurangi sampai `shedToPct` (50%).
  - Siklus 1–24 jam, sampai 20 siklus. Stop menarik semua order; Close juga menutup posisinya.
- **Penjadwalan:** semua jenis plan bisa diberi waktu mulai (`startAt`, maksimal 7 hari ke depan) dan "Repeat daily". Margin dan market dipesan sejak dijadwalkan.
- **Analytics bot** (`GET /api/bots`): skor eksekusi 0–100 per plan (rata-rata cost vs arrival, porsi maker, dan completion), ranking, serta ringkasan per jenis (jumlah run, win rate, PnL, volume).
- **Win probability:** di Agentic Trade dan TWAP, peluang TP tersentuh sebelum SL untuk harga tanpa drift: SL ÷ (TP + SL). Ini garis dasar tanpa edge, bukan ramalan.
- **Dead-man switch:** aktif otomatis selama hanya Market Maker yang memasang order (Hyperliquid, Aster, Paradex).
- **RFQ** (Paradex, Lighter): Trade tab bisa meminta quote untuk satu ukuran sekaligus, dan TWAP bisa meminta quote dulu untuk slice besar (`otcAboveUsd`).
  - Lighter: quote-nya harga order book setelah maker menambah likuiditas, bukan harga privat yang mengikat.
  - Paradex: RFQ harus diaktifkan sekali dari key utama di app Paradex.

Belum dicoba dengan key sungguhan: dead-man switch dan RFQ di Hyperliquid, Aster, Paradex, dan Lighter.

