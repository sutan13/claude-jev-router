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
- `hooks/router.ts` → logika murni: `pickTier`, `pickEffort`, `decide`, `switchPaysOff`, `redact`, `isAcknowledgement`, `requestCost`, `report`
- Catatan evaluasi: `$.store`, satu key per hari (`turns:YYYY-MM-DD`), berisi `JevTurnLog[]`; jangan pernah menyimpan teks prompt atau jawaban
- `hooks/router.test.ts` → test (import dari `claude-code/testing`)
- `types/index.d.ts` → tipe bersama (`JevDecision`, `JevTier`, dll.)
- `.claude-plugin/plugin.json` → manifest + `userConfig` (opsi plugin); `.claude-plugin/marketplace.json` → marketplace `jev-local`

## jev-codex (folder `codex/`)

Program terminal terpisah untuk OpenAI Codex (Node.js ≥ 18.17, JavaScript ESM dengan `// @ts-check`, tanpa dependency).
Hook Codex tidak bisa mengganti model, jadi ia menjalankan `codex exec --json ... resume <sesi> -` per giliran.

- Test: `cd codex && npm test` (`node:test`, Codex palsu di `test/fixtures/fake-codex.mjs`, Jev palsu; tanpa network)
- `src/router.mjs`: logika murni (port dari `hooks/router.ts` dengan tier luna/sol/astra) — perubahan logika routing
  di salah satu versi sebaiknya disamakan di versi lainnya
- `src/session.mjs`: state per sesi (mode, pin, cache guard, statistik); `src/codex.mjs`: menjalankan Codex dan
  menampilkan event JSONL; `src/config.mjs`: flag, env, file config; `bin/jev-codex.mjs`: loop terminal

## Aturan

- Setiap perubahan perilaku harus ada test-nya: `hooks/router.test.ts` (`claude plugin test .`) atau `codex/test/` (`npm test`), dan semuanya harus lulus.
- Logika baru taruh di `router.ts` (fungsi murni, mudah dites); `register.ts` hanya untuk wiring.
- Jangan pernah mengirim kredensial atau isi `<pasted_content>` ke TypeSafe: semua teks lewat `redact()` dulu.
- Kalau Jev gagal/timeout/tidak ada key, model yang sedang jalan harus dipertahankan.
- Opsi baru di `userConfig` (plugin.json) juga didokumentasikan di `README.md`.
- Rilis: naikkan `version` di `.claude-plugin/plugin.json`, lalu `claude plugin tag .`.
- README dan dokumentasi untuk pengguna ditulis dalam Bahasa Indonesia; komentar kode dalam bahasa Inggris.
