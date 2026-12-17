# dsh-media-video-downloader-pro (Video Download)

A DeepSeek Harness (DSH) plugin for **understanding and downloading videos / image posts**.

- Chat tool `video_lens`: **understand first, then decide whether to download** — sample frames into timestamped contact sheets (videos) or download original images into numbered sheets (image posts), then let the model read them with `read_image`.
- Sidebar panel **「视频下载」 / Video Download**: **download only**. The default weight order is **download mode first** (`Video` / `Audio only (MP3)` / `Skip video`), then the large **video quality cards** (resolution, codec, recommended/VIP, best available selected by default), audio track, and extras (covers, image-post images, author avatar).
- Files are saved to an ordinary folder shared by **all sessions and projects**; the Downloads list scans that folder. Change the save folder right inside the Downloads card with the native OS folder picker.
- Lights-out design: blue/white Quiet Workbench built on DSH theme tokens (`--dsw-alias-*`); light and dark themes are both verified. Wide screens use two columns (workbench on the left, queue & downloads on the right); below 900px it becomes a single column with a sticky summary/action bar.

Current version: **1.0.0**

## Installation

Install as a DSH bundle from GitHub (recommended):

```bash
# from the public repository
dsh plugin --profile desktop add github:xin96536129-art/dsh-media-video-downloader-pro

# or use the prebuilt tarball attached to the GitHub Release
dsh plugin --profile desktop add https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v1.0.0/dsh-media-video-downloader-pro-1.0.0.tgz

# local development: link the checkout
dsh plugin --profile desktop add ./dsh-media-video-downloader-pro

# or from an unpacked release archive
dsh plugin --profile desktop add ./dsh-media-video-downloader-pro-1.0.0

# npm publishing is not yet enabled for this package
```

Restart DSH after installing or changing server-side code (the host caches plugin modules). `client.js` changes only need a page refresh.

Requirements:

- DSH `>=0.2.0-rc.2` (tested on DSH 0.3.0-rc.2), Node.js `>=22`, Python 3.
- `ffmpeg` on `PATH` (or set `ffmpegPath` in the plugin config; an executable or its folder both work). `yt-dlp` is vendored under `vendor/` and invoked via Python; no separate install is needed.
- Optional: log in to Bilibili (QR code or Cookie) to unlock 1080P / higher frame rates / 4K / HDR / 8K, depending on your account and the video itself.

## Features

### Download panel (`视频下载`)

1. Paste a video / image-post link → **Parse** (Enter works too; the input has a clear button). Parse failures show the complete error with retry.
2. A media card shows cover, title (up to 3 lines), author, duration, source, and kind.
3. Choose assets (default `Video` mode):
   - **Download mode** (top of the selector): `Video` / `Audio only (MP3)` / `Skip video`. Audio-only is offered only for Bilibili / yt-dlp; Skip video appears only when the source actually has covers / images / avatar; pure-audio sources show a note; image posts have no mode selector (the step title becomes "Choose images").
   - **Video quality**: primary cards are grouped by resolution / platform quality tier (different fps or codec variants of the same tier share one card) with recommended / VIP badges and the default variant's fps / codec. The first card is selected by default; more than 6 groups fold behind "More qualities". **Advanced options** under the cards let you override **frame rate** and **codec** (default: Auto (recommended)); every option comes from real platform variants (Bilibili AVC/HEVC/AV1 + `frameRate`, all yt-dlp fps/codec combinations, Xiaohongshu multi-codec, Douyin tiers + ffprobe fps). Platforms without metadata show "unavailable" instead of invented choices.
   - **Audio track** (Bilibili): choose a track; optionally save a separate audio track / convert to MP3 (MP3 requires the extra audio track). MP3 without ffmpeg may fall back to M4A.
   - **Image-post images**: thumbnail multi-select, select all / clear, first 12 shown with "Show all".
   - **Extras**: covers (multi-select) and author avatar.
4. A sticky action bar shows the current selection summary and **Start download**. Success/failure feedback is announced via `aria-live` / `role=status` / `role=alert`.
5. **Download queue**: determinate or indeterminate progress bars, "Muxing…" state, Cancel (canceled jobs use neutral styling), per-item details folded beyond 3 items, Retry for the most recent failed job, and partial-failure status.
6. **Downloads**: grouped by Today / Yesterday / Earlier with type icon, size and relative time; Open selects the file in Explorer / Finder; shows 60 items at a time with "Show more". At the bottom, the current save folder is shown; **Change** opens the native OS folder picker (Explorer-style dialog on Windows with folder creation and drive navigation). Picking a folder saves it immediately, rescans Downloads and syncs the Settings page; canceling changes nothing. If the picker is unavailable, the card falls back to manual path input.

### Settings (in-panel sub-view)

- **Saving & network**: save folder, proxy (system / online / offline / none), Cookie file (Netscape format, `#HttpOnly_` supported).
- **Cookies & sign-in**: read cookies from browser (yt-dlp only; clears the Cookie file setting), Bilibili account status, QR login (on-demand; stops polling on expiry and can regenerate), paste Cookie, sign out.
- **Engines**: yt-dlp version, ffmpeg readiness and path.
- Advanced options (`maxFrames`, `minFrames`, `sheetCanvas`, `sheetCells`, `jpegQuality`, `workTtlHours`, `ffmpegPath`, `ytdlpPath`, `browserPath`, ...) remain in `$DSH_HOME/video-lens/config.json`.

### Tool `video_lens`

| action | Description |
|---|---|
| `probe` | Parse metadata and asset lists without downloading |
| `understand` | Videos: timestamped contact sheet (3×3). Image posts: numbered sheet of original images |
| `zoom` | Enlarge one cell of a sheet |
| `download` | Start an asynchronous download job; returns `jobId` (poll via panel / `list`) |
| `list` | Items understood in this session |
| `cleanup` | Clean this session's temporary files and expired records |

Typical flow: `probe` → `understand` → `read_image` → ask the user → `download`.

`download` parameters:

- `preset`: `highest` (default) / `fhd` / `hd` / `sd`
- `variantId`: optional exact stream ID (`qualityJson[].id` / `assets.videos[].id` from `probe`) for a specific variant (e.g. Douyin 4K original or Bilibili 60fps HEVC); takes precedence over `preset`
- `preset` is a cap: `fhd`/`hd`/`sd` return an error when no stream fits instead of silently upgrading; `highest` picks the first recommended stream
- `mode`: `video` (default) / `audio`
- `audioId`, `cover: true`, `streamUrl` (+ `audioUrl`), etc. — see the Chinese README for the full table.

## Configuration

Config lives in `$DSH_HOME/video-lens/config.json`. The panel only exposes everyday fields (save folder, proxy, cookies, login, engine status); other values can be edited there:

```json
{
  "downloadDir": "C:/Users/you/Downloads/video-lens",
  "proxy": "",
  "maxFrames": 50,
  "minFrames": 6,
  "sheetCells": 9,
  "jpegQuality": 5,
  "workTtlHours": 24
}
```

Runtime state: `cookies.txt`, `ttwid.json`, `browser-profile/`, `state-<session>.json` under `$DSH_HOME/video-lens/`.

## HTTP routes (same origin)

Under `/api/video-lens/`: `state`, `probe`, `download`, `cancel`, `jobs`, `history`, `settings`, `image`, `open`, `folder-picker` (POST only; returns the picked folder or `{ canceled: true }`), plus login routes `login`, `logout`, `login/status`, `login/browser`, `login/cookies`, `qr/start`, `qr/poll`.

- `/open` only opens existing files inside the save folder / work directory; on Windows paths containing `"`, CR/LF or control characters are rejected before calling Explorer.
- `/folder-picker` starts a native folder dialog on the host. No user input is interpolated into the script; the starting folder comes from server config via an environment variable. Only one picker can be open at a time, and it times out after 5 minutes. It only returns a path — persisting is still validated by `POST /settings`.
- `/image?p=` only serves files inside the work directory; `/image?url=` only serves remote images registered during parsing (with content sniffing).

## Known limitations

- Bilibili anonymous access is limited to 480P; higher qualities require login/VIP and depend on the video.
- Douyin lists `1080P 高清`, `720P 无水印` and — when available — an **original (`原画`)** option (`ratio=default`, labeled with size; default only when ≤1 GB; 4K originals can be ~10 GB). FPS is filled by ffprobe when available. The share page exposes only H.264; HEVC / higher-fps ladders (`play_addr_265` etc., requiring signed web/app APIs) are not integrated yet.
- Xiaohongshu now keeps every codec variant at the same resolution (H.264/H.265/AV1/H.266) and prefers the `originVideoKey` original when present; FPS is filled by ffprobe when available. Higher qualities still depend on a platform Cookie / anti-bot checks.
- yt-dlp sources list every height returned by the site and pick the best fps/codec per height, but the UI displays resolution/codec, not fps explicitly.
- Browser-fallback sources yield one generic video stream.
- Cookie reading from Chrome 127+ may fail due to App-Bound Encryption; use cookies.txt.
- HLS (`m3u8`) direct streams are not supported for download.
- Native folder picker requires a desktop OS with `powershell.exe` (Windows), `osascript` (macOS), or `zenity`/`kdialog` (Linux). Otherwise the panel falls back to manual input.
- Pure-audio sources are handled by `mode: "audio"`; `Skip video` requires at least one extra asset selected.
- Retry in the panel applies to the latest failed submission only.

## Testing

```bash
node test/client-harness.mjs   # bundle loads, slots register
node test/client-source.mjs    # 58 offline source guards (tokens, i18n, a11y, regressions, advanced quality selection)
node test/regression.mjs       # 105 offline regression checks
node test/douyin-quality.mjs   # 13 Douyin quality helper checks
node test/quality.mjs          # 39 quality model / yt-dlp / XHS / ffprobe checks
node test/engine-selection.mjs # 13 native selection/filename integration checks (local HTTP)
node test/privacy.mjs          # 4 privacy-audit self-tests
node test/harness.mjs
node test/api-harness.mjs
node scripts/selfcheck.mjs     # marketplace/package structure self-check
```

All tests are offline and use temporary directories; they do not touch real downloads.

`node scripts/selfcheck.mjs --tests` also runs 42 structure checks, including privacy gates: shipped text may not contain local paths / personal email / credentials; the plugin directory may not contain runtime cookies, config, or browser profiles; and `vendor` may not contain Python bytecode caches.

## AI-generated content notice

The UI redesign, parts of this documentation and the test guards in the releases above were produced with AI assistance, then checked against real pages and reviewed. The backend engines and vendored dependencies come from the MIT-licensed upstream projects acknowledged in the Chinese README; users should verify third-party platform availability and license terms for their own environment.

## License

MIT. See `LICENSE` and the Chinese README for acknowledgements of MIT-licensed upstream projects whose native engines and vendored yt-dlp were adapted.
