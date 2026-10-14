# jev-router

Plugin Claude Code yang memakai **Jev** (TypeSafe AI) untuk memilih model Claude dan level effort thinking
yang paling murah tapi masih cukup untuk setiap prompt.

## Cara kerja
1. Saat kamu mengirim prompt, plugin mengirim prompt itu (plus potongan konteks singkat) ke `POST https://api.typesafe.ai/v1/systemone`
   dengan 3 pertanyaan: `tier` (choice: haiku/sonnet/opus[/fable]), `effort` (score 5 level), `continuation` (noul).
2. Tier dipilih dengan *risk tolerance*: tier termurah yang peluang "butuh tier lebih kuat"-nya ≤ `riskTolerance`.
3. Effort = skor Jev dibulatkan, dibatasi `minEffort`..`maxEffort` (default maks `high` untuk hemat).
4. Prompt lanjutan ("ok", "lanjut") memakai keputusan sebelumnya supaya prompt cache tidak hilang.
5. Cache guard: pada percakapan panjang (> `cacheGuardMessages` pesan) plugin tidak turun ke model lebih murah,
   karena ganti model membuang prompt cache dan biasanya malah lebih mahal.
6. Subagent tidak diubah. Bila Jev gagal / tidak ada API key, model sesi dipakai seperti biasa.

## Status line (otomatis)
Begitu Claude Code dibuka, status line menampilkan misalnya:
`jev ● auto │ sonnet·medium 97% │ H3 S2 O1 │ 412k tok`
(mode │ keputusan terakhir + keyakinan Jev │ jumlah keputusan haiku/sonnet/opus │ total token sesi).
`jev ⚠ no API key` berarti key belum terbaca; `kept opus: cache` berarti cache guard menahan model.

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

## Lisensi
MIT — lihat [LICENSE](LICENSE).
