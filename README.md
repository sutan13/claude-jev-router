# jev-router

Plugin Claude Code yang memakai **Jev** (TypeSafe AI) untuk memilih model Claude dan level effort thinking
yang paling murah tapi masih cukup untuk setiap prompt.

## Cara kerja
1. Saat kamu mengirim prompt, plugin mengirim prompt itu (plus potongan konteks singkat) ke `POST https://api.typesafe.ai/v1/systemone`
   dengan 3 pertanyaan: `tier` (choice: haiku/sonnet/opus[/fable]), `effort` (score 5 level), `continuation` (noul).
2. Tier dipilih dengan *risk tolerance*: tier termurah yang peluang "butuh tier lebih kuat"-nya ≤ `riskTolerance`.
3. Effort = skor Jev dibulatkan, dibatasi `minEffort`..`maxEffort` (default maks `high` untuk hemat).
4. Prompt lanjutan memakai keputusan sebelumnya supaya prompt cache tidak hilang. Prompt yang isinya hanya kata
   konfirmasi ("ok", "okey push", "lanjut aja", "sip", "gas") langsung dibawa tanpa memanggil Jev.
5. Hanya prompt yang kamu ketik sendiri (terminal, Remote Control, SDK) yang di-route. Notifikasi background task,
   pesan agent lain (herdr `<hc from=…>`, peer), dan tugas terjadwal tetap memakai model yang sedang jalan.
6. Cache guard: turun ke model lebih murah di tengah percakapan berarti menulis ulang seluruh prompt cache.
   Plugin menghitung ongkos itu dari ukuran konteks request terakhir dan harga tiap model, dan hanya mengizinkan
   turun kalau penghematannya balik modal dalam `switchHorizon` request (default 10). Kalau sudah idle lebih lama
   dari `cacheTtlMinutes` (default 60), cache sudah dingin dan pindah model selalu boleh. Contoh di konteks ±220k:
   opus → haiku boleh, opus → sonnet ditahan.
7. Bila Jev gagal, timeout (`jevTimeoutMs`, default 3000) atau tidak ada API key, model yang sedang jalan
   dipertahankan (kecuali kamu baru ganti lewat `/model`). Turn dari slash command/skill tidak pernah turun di bawah model sesi. Subagent tidak diubah.
8. Sebelum dikirim ke TypeSafe, blok `<pasted_content>` dan teks yang mirip kredensial (API key, token, Bearer,
   password=…, private key) diganti `[secret]` / `[pasted content]`.

## Status line (otomatis)
Begitu Claude Code dibuka, status line menampilkan misalnya:
`jev ● auto │ sonnet·medium 97% │ H3 S2 O1 │ 412k tok`
(mode │ keputusan terakhir + keyakinan Jev │ jumlah keputusan haiku/sonnet/opus │ total token sesi).
`jev ⚠ no API key` berarti key belum terbaca; `kept opus: cache` berarti cache guard menahan model, `jev timeout` berarti TypeSafe terlalu lama.

## Instalasi global
Folder ini adalah marketplace lokal `jev-local`, terpasang di user scope (aktif di folder mana pun):
```
claude plugin marketplace add ~/claude-plugins/jev-router
claude plugin install jev-router@jev-local --scope user
```
Setelah mengedit file di folder ini, jalankan `/reload-plugins` di Claude Code.

## Setup
- API key: `env.TYPESAFE_API_KEY` di `~/.claude/settings.json` (berlaku global), atau `export TYPESAFE_API_KEY=...`.
- Opsi lain: `/plugin configure jev-router@jev-local`.

## Perintah
- `/jev` — status, keputusan terakhir, dan pemakaian token per model
- `/jev auto` | `/jev suggest` | `/jev off`
- `/jev pin opus high` — paksa model/effort (Jev tidak dipanggil), `/jev unpin`

- `/jev good` | `/jev bad` — nilai jawaban terakhir (bisa diganti dengan mengetik ulang)
- `/jev report` — laporan 7 hari terakhir; `/jev report 30` untuk 30 hari (maksimal 90)

## Evaluasi
Setiap giliran di mode `auto` yang modelnya diatur router dicatat di komputer kamu: waktu, model, effort, asal keputusan, keyakinan Jev, token,
dan perkiraan biaya. **Isi prompt dan jawaban tidak dicatat**, dan catatan tidak dikirim ke mana pun. Catatan lebih
dari 90 hari dihapus otomatis.

`/jev report` menampilkan perkiraan biaya dibanding selalu memakai Opus, jumlah giliran dan penilaian per model, dan
saran setelah ada minimal 5 penilaian untuk pilihan router. Cara membacanya:
- Biaya dihitung dengan harga API dan jumlah token yang sama. Penulisan ulang cache karena pindah model dihitung sebagai
  biaya router. Untuk paket langganan, anggap sebagai perbandingan kuota, bukan tagihan.
- Hanya percakapan utama; subagent tidak dihitung.
- Untuk uji banding, kerjakan tugas yang sama di sesi baru dengan `/jev pin opus`, lalu nilai keduanya. Penilaian
  pilihan router dan hasil `pin` ditampilkan terpisah.

## Biaya Jev
$0.042 per 1 juta token input (output gratis). ±500 token per prompt ≈ $0.00002.

## Install dari GitHub
Di prompt Claude Code:
```
/plugin install jev-router --marketplace sutan13/claude-jev-router
```
Dari shell:
```
claude plugin install jev-router --marketplace sutan13/claude-jev-router
```
Lalu set API key TypeSafe di `~/.claude/settings.json`: `"env": { "TYPESAFE_API_KEY": "..." }`.

## Versi Codex

Untuk OpenAI Codex ada `jev-codex` di folder [`codex/`](codex/README.md): program terminal yang menjalankan Codex
dengan model (`gpt-6-luna` / `gpt-6.2-sol` / `gpt-6.3-astra`) dan effort pilihan Jev untuk setiap prompt.
Hook Codex tidak bisa mengganti model, jadi versi ini membungkus Codex, bukan plugin.

## Lisensi
MIT — lihat [LICENSE](LICENSE).
