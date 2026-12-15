# jev-codex

Versi Codex dari jev-router: program terminal yang menjalankan **OpenAI Codex** dan memakai **Jev** (TypeSafe AI)
untuk memilih model dan level reasoning effort termurah yang masih cukup untuk setiap prompt.

Kenapa bukan plugin seperti versi Claude Code? Hook di Codex hanya bisa memblokir prompt atau menambah konteks:
hook tidak bisa mengganti model. Jadi `jev-codex` membungkus Codex: kamu mengetik prompt di `jev-codex`, ia bertanya
ke Jev, lalu menjalankan `codex exec` dengan model dan effort pilihan Jev, tetap di sesi Codex yang sama.

## Syarat

- Node.js 18.17 atau lebih baru
- Codex CLI terpasang dan sudah login (`codex login`, atau `CODEX_API_KEY`)
- API key TypeSafe (console.typesafe.ai/keys)

## Instalasi

```bash
git clone https://github.com/sutan13/claude-jev-router
cd claude-jev-router/codex
npm install -g .
```

`npm install -g .` menautkan folder ini, jadi jangan hapus hasil clone-nya. Update cukup dengan `git pull`.

Lalu set key TypeSafe (misalnya di `~/.zshrc` atau `~/.bashrc`):

```bash
export TYPESAFE_API_KEY="key-kamu"
```

## Pemakaian

```bash
cd proyek-kamu
jev-codex
```

Ketik prompt seperti biasa. Sebelum tiap giliran, baris abu-abu menunjukkan keputusan Jev dan model yang dipakai:

```
› rename fungsi getUser jadi fetchUser
jev → luna · low (92%) ▸ gpt-6-luna · low
$ rg -l getUser
✎ update src/user.ts

Selesai: getUser sudah diganti jadi fetchUser di 3 file.

gpt-6-luna · low · in 9120 (cached 6400) · out 140 · 6.2s
```

Opsi:

- `jev-codex "prompt pertama"`: langsung kirim prompt pertama
- `--mode auto|suggest|off`: `suggest` hanya menampilkan pilihan Jev tanpa mengganti model
- `--sandbox read-only|workspace-write|danger-full-access` (default `workspace-write`)
- `--resume <id sesi>`: lanjutkan sesi Codex yang sudah ada (id-nya dicetak saat keluar)
- `--codex <path>`: lokasi binary codex kalau tidak ada di PATH
- `--skip-git-repo-check`: izinkan jalan di luar repo Git

Di dalam sesi:

- `/jev`: status, keputusan terakhir, jumlah giliran per tier, dan token per model
- `/jev auto` | `/jev suggest` | `/jev off`
- `/jev pin astra high`: paksa tier/effort (Jev tidak dipanggil), `/jev unpin`
- `/new`: mulai sesi Codex baru
- `/exit` atau Ctrl+D: keluar. Ctrl+C menghentikan giliran yang sedang jalan.
- Baris yang diakhiri `\` berlanjut ke baris berikutnya; teks yang di-paste dikirim sebagai satu prompt.

## Tier

| Tier | Model default | Untuk |
|---|---|---|
| `luna` | `gpt-6-luna` | tugas ringan: rename, format, pertanyaan singkat |
| `sol` | `gpt-6.2-sol` | coding sehari-hari: fitur, test, bug biasa |
| `astra` | `gpt-6.3-astra` | pekerjaan sulit: refactor besar, desain, bug rumit |

Model default diambil dari katalog Codex CLI 0.177 (Desember 2026). Kalau OpenAI merilis model baru, ganti di config.

## Cara kerja

1. Prompt yang isinya hanya konfirmasi ("ok", "lanjut aja", "gas") langsung memakai keputusan sebelumnya tanpa memanggil Jev.
2. Prompt lain dikirim ke Jev (plus potongan prompt sebelumnya dan balasan terakhir), dengan pertanyaan `tier`, `effort` dan
   `continuation`, sama seperti versi Claude Code. Tier dipilih dengan *risk tolerance*: tier termurah yang peluang
   "butuh tier lebih kuat"-nya ≤ `riskTolerance`. Effort dibatasi `minEffort`..`maxEffort`.
3. Cache guard: model lain tidak bisa memakai prompt cache percakapan, jadi pindah ke model lebih murah di tengah percakapan
   panjang berarti membayar ulang seluruh konteks. Turun tier ditahan (`kept astra: cache`) kalau konteks per request lebih
   dari `cacheGuardTokens` dan giliran terakhir belum lewat `cacheTtlMinutes`. Naik tier selalu boleh.
   Kedua angka default ini perkiraan; sesuaikan dengan pemakaianmu.
4. Codex dijalankan dengan `codex exec --json -m <model> -c model_reasoning_effort=<effort> resume <sesi> -`.
   Prompt dikirim lewat stdin.
5. Bila Jev gagal, timeout (`jevTimeoutMs`, default 3000) atau tidak ada key, model yang sedang jalan dipertahankan.
6. Sebelum dikirim ke TypeSafe, blok `<pasted_content>` dan teks yang mirip kredensial diganti `[secret]` / `[pasted content]`.

## Config

Semua opsional. Simpan di `~/.config/jev-codex/config.json` (atau path di `JEV_CODEX_CONFIG`):

```json
{
  "mode": "auto",
  "riskTolerance": 0.25,
  "minEffort": "low",
  "maxEffort": "high",
  "jevModel": "jev-latest",
  "jevTimeoutMs": 3000,
  "models": { "luna": "gpt-6-luna", "sol": "gpt-6.2-sol", "astra": "gpt-6.3-astra" },
  "cacheGuardTokens": 40000,
  "cacheTtlMinutes": 10,
  "sandbox": "workspace-write",
  "codex": "codex"
}
```

`TYPESAFE_API_KEY` di environment selalu didahulukan dari `apiKey` di file. `JEV_CODEX_BIN` bisa menggantikan `codex`.
Effort yang tersedia: `low`, `medium`, `high`, `xhigh`, `max` (`maxEffort` default `high` untuk hemat).

## Bedanya dengan Codex biasa

- Tampilannya terminal sederhana: tidak ada tampilan diff, approval, atau slash command bawaan Codex.
- `codex exec` tidak pernah bertanya izin: Codex bekerja di dalam sandbox (`workspace-write` = boleh mengubah file
  di folder proyek dan menjalankan perintah). Perintah yang butuh izin lebih dari sandbox akan gagal, bukan ditanyakan.
- Belum mendukung lampiran gambar.

## Biaya Jev

$0.042 per 1 juta token input (output gratis). ±500 token per prompt ≈ $0.00002.

## Pengembangan

```bash
npm test
```

Test memakai `node:test`, Codex palsu (`test/fixtures/fake-codex.mjs`) dan Jev palsu: tidak butuh network, akun OpenAI
atau key TypeSafe. Tidak ada dependency.
