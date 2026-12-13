# jev-router

Plugin Claude Code (hooks module) yang memilih model Claude dan level effort termurah yang masih cukup
untuk tiap prompt, berdasarkan jawaban TypeSafe Jev (`POST https://api.typesafe.ai/v1/systemone`).
Penjelasan cara kerja lengkap ada di `README.md`.

## Perintah

- Test: `claude plugin test .` (menjalankan semua `*.test.ts` lewat Bun di dalam binary Claude Code; tidak butuh network atau API key, `http.fetch` di-mock)
- Validasi manifest: `claude plugin validate .` (satu warning yang sudah diketahui: belum ada icon)
- Tidak ada `package.json` dan tidak ada dependency: jangan jalankan `npm install` / `bun install`.
- `tsc` tidak bisa dijalankan dari repo ini saja: `tsconfig.json` meng-extend
  `.claude-plugin/types/tsconfig.json` yang dibuat Claude Code secara lokal dan tidak di-commit.
  Pakai `claude plugin test .` sebagai pengecekan utama.

## Struktur

- `hooks/hooks.json` → mendaftarkan module `hooks/register.ts`
- `hooks/register.ts` → wiring ke Claude Code (`on(...)`, status line, perintah `/jev`, panggilan HTTP ke Jev)
- `hooks/router.ts` → logika murni: `pickTier`, `pickEffort`, `decide`, `switchPaysOff`, `redact`, `isAcknowledgement`
- `hooks/router.test.ts` → test (import dari `claude-code/testing`)
- `types/index.d.ts` → tipe bersama (`JevDecision`, `JevTier`, dll.)
- `.claude-plugin/plugin.json` → manifest + `userConfig` (opsi plugin); `.claude-plugin/marketplace.json` → marketplace `jev-local`

## Aturan

- Setiap perubahan perilaku harus ada test-nya di `hooks/router.test.ts`, dan `claude plugin test .` harus lulus.
- Logika baru taruh di `router.ts` (fungsi murni, mudah dites); `register.ts` hanya untuk wiring.
- Jangan pernah mengirim kredensial atau isi `<pasted_content>` ke TypeSafe: semua teks lewat `redact()` dulu.
- Kalau Jev gagal/timeout/tidak ada key, model yang sedang jalan harus dipertahankan.
- Opsi baru di `userConfig` (plugin.json) juga didokumentasikan di `README.md`.
- Rilis: naikkan `version` di `.claude-plugin/plugin.json`, lalu `claude plugin tag .`.
- README dan dokumentasi untuk pengguna ditulis dalam Bahasa Indonesia; komentar kode dalam bahasa Inggris.
