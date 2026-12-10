# amd-web

**English** | [中文说明](./README-CN.md)

An all-in-one Apple Music web station built with **Rust (Axum)**, **Web Crypto API**, and **WebAssembly**. Static assets and curated classical catalogs are embedded into a single backend binary, while media decryption, lossless ALAC-to-FLAC transcoding, MP4/FLAC tagging, and disk writing run locally in the browser.

## Features

- **Hardware-Accelerated Local Decryption**: Uses browser-native Web Crypto (`AES-CBC`) to batch-decrypt fMP4 samples with in-place box patching, falling back automatically to `cbcs.wasm` / `am_media_bg.wasm` for pattern CBCS, `lite` templates, PlayReady, A/V muxing, and OPFS defragmentation.
- **Hi-Res Audio, 4K MV & Radio**: Supports Hi-Res Lossless (up to 24-bit/192kHz ALAC), Lossless, Dolby Atmos (E-AC-3 JOC), up to 4K Dolby Vision/HDR Music Videos (with MSE in-browser playback and `c608` caption repair), and both track-based and single-episode Apple Music stations.
- **In-Browser ALAC to FLAC**: Streams decrypted ALAC directly through a WASM FLAC encoder with full Vorbis Comment metadata and embedded cover art.
- **Direct Local Disk Writing**: Writes directly to an authorized folder via the File System Access API with skip-if-exists, download queue, configurable track/segment concurrency, and up to 3 automatic retries (`error.txt` logged on failure).
- **Syllable-Synced Lyrics Engine**: Parses Apple Music TTML/LRC (embedded and/or standalone files), aligns untimed bilingual translations to word-level timestamps via dynamic programming, preserves background vocals (`x-bg`), applies Dolby Atmos `lyricOffset`, and supports external Subsonic/TTML lyrics APIs.
- **Complete Metadata & Extras**: Dedicated Web Worker writes full tags (composer/work/movement, ISRC, UPC, copyright, record label, codec, explicit rating, editorial notes, custom-resolution artwork) and optionally downloads `cover.jpg`, `metadata.json`, and matched Qobuz Digital Booklet PDFs.
- **Local Wrapper & Remote Compat Mode**: Connects to local multi-region Wrapper/Hiro nodes (with automatic `config.yaml` sync and a 3-process Python `rinha_worker.py` pool for offline key derivation) or a remote compatible API via `X-Compat-Key`.
- **Multi-Region Discovery & Library**: Supports 40+ storefronts, multi-region decryption, custom display languages, New Releases, curated classical catalogs (conductors, orchestras, labels, sopranos, mezzo-sopranos), artist/label pages, similar albums, and personal library access (`Media-User-Token` is stored strictly in browser `localStorage`).

## Quick Start

### Requirements

- **Rust** toolchain (to build the server)
- **Python 3** with `rinha` installed (only required when deriving `contentKey` offline)
- **Chromium-based browser** (Chrome / Edge) accessed over `localhost` or `HTTPS` for full Web Crypto, OPFS, and File System Access API support

### Configuration (`config.yaml`)

Place `config.yaml` in the working directory (a basic template is created automatically on first run):

```yaml
server:
  web_listen: "0.0.0.0:3000"

# Local wrapper directory (auto-syncs regional ports)
path: /root/wrapper

# Regional wrapper nodes (add multiple storefronts as needed)
cn:
  listen-port: "0.0.0.0:7111"

# Apple Music Developer Bearer Token (auto-fetched if left empty)
developerToken: ""

# Optional: device_id for offline Rinha key derivation (or env WRAPPER_DEVICE_ID)
# device_id: ""

# Optional: Qobuz Digital Booklet PDF matching
# token: "your_qobuz_user_auth_token"
# proxy_images_pdfs: true

# Optional: default lyrics behavior
# save_local: false
# save_lyrics: ["ttml", "lrc"]
# embed_lyrics_switch: true
# embed_lyrics: "ttml"
```

Optional environment variables: `RINHA_WORKER_SCRIPT`, `RINHA_PYTHON`, `RINHA_DIR`, `WRAPPER_DEVICE_ID`.

### Build & Run

```bash
cargo build --release
./target/release/<binary_name>
```

Open `http://localhost:3000` in your browser.

## Usage

- **Naming Templates**: Customize folder and track formats in Settings using `{artist}`, `{album}`, `{disc}`, `{track}`, `{title}`, `{year}`, `{upc}`, `{isrc}`, `{codec}`, `{explicit}`, and `{trackCount}`.
- **Remote Compat Mode**: Enter an API key (`API_KEY` or `https://token@host`) in Settings and click **Fetch** to sync remote regions without running local wrapper nodes.
- **Direct Link Download**: Paste an Apple Music URL in the search bar and click the download button, or open `/?dl=<encoded_url>&quality=hires|lossless|atmos`.
- **Qobuz Booklet PDF**: Double-click any album card to fetch its Digital Booklet PDF on demand.

## Disclaimer

This project is for educational and technical research purposes only. Please comply with applicable laws and service terms, and do not use it for copyright infringement or commercial distribution.
