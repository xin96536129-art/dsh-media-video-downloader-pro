# Video Downloader Pro

**视频下载器pro** is a video downloader and visual analysis plugin for DeepSeek Harness. Save videos, image galleries and covers from Bilibili, Douyin, Xiaohongshu and other sites via yt-dlp, or ask the AI to inspect a specific time range.

The package ID remains `dsh-media-video-downloader-pro` and the sidebar still says **Video Download**. The new display name is in the source tree. Existing release archives are unchanged; no reinstall or settings migration is needed.

- Chat tool `video_lens`: **understand first, then decide whether to download** — sample frames into timestamped contact sheets (videos) or download original images into numbered sheets (image posts), then let the model read them with `read_image`.
- In the **Video Download** panel, inspect a link, preview the cover and choose what to save. Inspection never starts a download. The destination folder below the link is shared by **all sessions and projects**.
- The panel ships two local crops of a sandstone courtyard. Controls follow the host's light or dark theme. After inspection the artwork contracts. Panels wider than 900px show selection and activity side by side; narrower panels stack them with a sticky selection summary.

**[v2.1.0 release](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.1.0)** · [Installable archive](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.0/dsh-media-video-downloader-pro-2.1.0.tgz): about 2.9 MB compressed, 11.1 MB unpacked. Requires DSH `>=0.3.0-rc.2` and Node.js `>=22`.

The bundled yt-dlp Python module and its accompanying files account for about 94% of unpacked bytes. There are no runtime npm dependencies. Python itself, browsers, FFmpeg and AI models are not bundled. Native site parsers do not require yt-dlp. See Installation for generic site, conversion and frame extraction requirements. Saved media and temporary frames use additional disk space.

### What changes in 2.1

- The panel API now requires an authenticated DSH owner session. Update the server and panel together, restart DSH and refresh the page.
- Changing accounts or saving settings invalidates preview handles. You may need to inspect again if a download had not started. Accepted jobs keep their destination. Switching folders refreshes history without clearing the queue; repeated clicks do not open multiple pickers.
- Verifying a cookie stops the current QR sign-in. If verification fails, generate a new QR code. Checking engine status does not rewrite the cookie file.
- Chat and the panel use one download plan. An expired explicit stream or audio ID is an error. Legacy `videoQn` alone can select the highest available tier at or below the cap. Without FFmpeg, Bilibili can save separate tracks but will not substitute another format for MP3. A saved cover with a failed video counts as partial success.

## Installation

On Desktop, use DSH Plugin Manager and check the version. These CLI examples target a separate Web profile, not the Desktop profile:

```bash
# install the verified 2.1.0 release
dsh plugin --profile web add https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.0/dsh-media-video-downloader-pro-2.1.0.tgz

# or install from the public repository
dsh plugin --profile web add github:xin96536129-art/dsh-media-video-downloader-pro

# local development: link the checkout
dsh plugin --profile web add link:./dsh-media-video-downloader-pro
```

Restart DSH after installing or changing server-side code (the host caches plugin modules). `client.js` changes only need a page refresh.

Requirements:

- DSH `>=0.3.0-rc.2`, Node.js `>=22`. The bundled yt-dlp module requires Python 3.11+ (also checks `py -3` on Windows). Alternatively use a standalone yt-dlp executable via `ytdlpPath` or PATH. Global yt-dlp configuration is ignored.
- Install `ffmpeg` and `ffprobe` on PATH, or set `ffmpegPath` to the executable or its folder.
- Optional: log in to Bilibili (QR code or Cookie) to unlock 1080P / higher frame rates / 4K / HDR / 8K, depending on your account and the video itself.

## Features

### Download panel (`视频下载`)

1. Paste a link or share text and choose **Inspect** (or press Enter). **Change** below the link opens the native folder picker, with manual input as a fallback.
2. Click the cover to preview it. Escape closes the preview and restores focus.
3. Choose assets (default `Video` mode):
   - **Download mode**: `Video`, `Audio only (MP3)` when audio is available on Bilibili / yt-dlp, or `Images only` for sources with artwork. Image posts go straight to image selection.
   - **Video quality**: primary cards are grouped by resolution / platform quality tier (different fps or codec variants of the same tier share one card) with recommended / VIP badges and the default variant's fps / codec. The first card is selected by default; more than 6 groups fold behind "More qualities". **Advanced options** under the cards let you override **frame rate** and **codec** (default: Auto (recommended)); every option comes from real platform variants (Bilibili AVC/HEVC/AV1 + `frameRate`, all yt-dlp fps/codec combinations, Xiaohongshu multi-codec, Douyin tiers + ffprobe fps). Platforms without metadata show "unavailable" instead of invented choices.
   - **Size**: `≈` estimates the selected stream from its size or bitrate and duration. It excludes additional audio and artwork. Unknown sizes are omitted.
   - **Audio track** (Bilibili): choose a track to merge and optionally save a copy. Without FFmpeg, Bilibili video and audio are saved separately. MP3 conversion and yt-dlp formats that require merging are blocked until FFmpeg is available.
   - **Image-post images**: thumbnail multi-select, select all / clear, first 12 shown with "Show all".
   - **Extras**: covers (multi-select) and author avatar.
4. A sticky action bar shows the current selection summary and **Start download**. Success/failure feedback is announced via `aria-live` / `role=status` / `role=alert`.
5. **Download queue**: progress when known, muxing and cancellation feedback, per-item details, per-job retry and partial-failure status.
6. **Downloads**: grouped by Today / Yesterday / Earlier. Filter the loaded list (up to 200 files) by name or extension, clear with Escape, and use the folder icon to locate files. Each file has independent progress and error feedback. The first 60 results are shown initially.

### Settings (in-panel sub-view)

- **Saving & network**: save folder, proxy (system / online / offline / none), Cookie file (Netscape format, `#HttpOnly_` supported).
- **Cookies & sign-in**: choosing a browser (yt-dlp only) or a Cookie file clears the other setting. Legacy configurations with both prefer the file and never switch accounts when it goes missing. Bilibili supports account status, QR login, pasting a Cookie and signing out.
- **Engines**: yt-dlp version, ffmpeg readiness and path.
- Advanced options (`maxFrames`, `minFrames`, `sheetCanvas`, `sheetCells`, `jpegQuality`, `workTtlHours`, `ffmpegPath`, `ytdlpPath`, `browserPath`, ...) remain in `$DSH_HOME/video-lens/config.json`.

### Tool `video_lens`

| action | Description |
|---|---|
| `probe` | Parse metadata and asset lists without downloading |
| `understand` | Adaptive contact sheets (up to nine cells per page by default) with an absolute timeline or image numbers |
| `zoom` | Enlarge one cell of a sheet |
| `download` | Start a transfer and return `jobId`. This does not mean the file is ready. |
| `status` | Look up a `jobId` from this session; check `status`, `partial` and the reported files |
| `cancel` | Request cancellation by `jobId`. Wait for `canceled`; finished files are retained. |
| `list` | Items understood in this session |
| `cleanup` | Clean this session's temporary files and expired records |

For inspection use `probe` → `understand` → `read_image` → optional `zoom`. Example: `{"action":"understand","url":"https://example.org/video","startSec":30,"endSec":60,"maxFrames":9}`. Times are seconds. `intervalSec` sets a desired step, with even redistribution if the budget is exceeded. Each run owns its folder. Passing `videoId` to `cleanup` preserves that run; an invalid ID aborts cleanup.

For an explicit save request, use `download` then `{"action":"status","jobId":"returned ID"}`. A successful query can report `running`, `done` (check `partial`), `error` or `canceled`. Finished jobs are kept in memory for up to 24 hours, at most 50 entries. After restart, use Downloads, not `list`.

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

Only orphan work directories marked for this `DSH_HOME` are eligible for automatic cleanup. Existing records can still use legacy directories. Failed or empty frames are not reused for direct or proxy seeks. Streamed downloads accept HTTP 206 only when the range covers the entire resource and the byte count matches.

## HTTP routes (same origin)

The entire `/api/video-lens/` prefix uses DSH `auth: required`. DSH checks credentials and origin; only a live owner can access the panel API, including history and artwork. For 401 sign in to DSH again. For 403 check the account and page origin. Media site cookies do not grant access.

Routes: `state`, `probe`, `download`, `cancel`, `jobs`, `history`, `settings`, `image`, `open`, `folder-picker`, `understand`, `zoom`, `list`, `cleanup`, plus login routes `login`, `logout`, `login/status`, `login/browser`, `login/cookies`, `qr/start`, `qr/poll`.

- **API change**: `POST /open` with `{"path":"absolute path"}` replaces GET. Resolved paths must remain in the download or work folder. Update the panel and backend together. JSON request bodies must be objects of at most 1 MiB.
- `POST /probe` returns display metadata and `info.ref`. Submit `{url,info:{ref},pick}` to `POST /download`. The server validates selections against its own results and re-probes expired references (10 minutes, up to 50 entries).
- `/folder-picker` starts a native folder dialog on the host. No user input is interpolated into the script; the starting folder comes from server config via an environment variable. Only one picker can be open at a time, and it times out after 5 minutes. It only returns a path — persisting is still validated by `POST /settings`.
- `/image?p=` only serves images inside the work directory; `/image?url=` requires a temporary image reference, not a URL. Remote artwork is limited to 32 MiB and checked by signature.

## Known limitations

- Bilibili anonymous access is limited to 480P; higher qualities require login/VIP and depend on the video.
- Douyin lists `1080P 高清`, `720P 无水印` and — when available — an **original (`原画`)** option (`ratio=default`, labeled with size; default only when ≤1 GB; 4K originals can be ~10 GB). FPS is filled by ffprobe when available. The share page exposes only H.264; HEVC / higher-fps ladders (`play_addr_265` etc., requiring signed web/app APIs) are not integrated yet.
- Xiaohongshu now keeps every codec variant at the same resolution (H.264/H.265/AV1/H.266) and prefers the `originVideoKey` original when present; FPS is filled by ffprobe when available. Higher qualities still depend on a platform Cookie / anti-bot checks.
- yt-dlp sources list every height returned by the site and pick the best fps/codec per height, but the UI displays resolution/codec, not fps explicitly.
- Browser-fallback sources yield one generic video stream.
- Cookie reading from Chrome 127+ may fail due to App-Bound Encryption; use cookies.txt.
- The browser fallback rejects HLS and DASH manifests (`m3u8`, `mpd`) rather than saving a playlist as a video.
- Resolution caps on Xiaohongshu originals use measured dimensions only. If unknown, use `highest` or select `xhs:origin` explicitly.
- Native folder picker requires a desktop OS with `powershell.exe` (Windows), `osascript` (macOS), or `zenity`/`kdialog` (Linux). Otherwise the panel falls back to manual input.
- Pure-audio sources use `mode: "audio"`. MP3 requires FFmpeg. Submit separate requests for yt-dlp video and extra MP3; `audioUrl` is only for muxing with `streamUrl`. `Images only` requires at least one extra asset selected.
- Retry applies to failed requests retained by this panel (up to 50). Reloading clears them. Partial successes are not retried wholesale.

## Testing

```bash
npm test                            # isolated offline scripts, including test/*.test.mjs
node scripts/selfcheck.mjs --tests  # privacy, structure and regression tests in source checkout
node scripts/selfcheck.mjs          # privacy and structure only, also works in unpacked package
```

The runner uses temporary directories and no live accounts. Install FFmpeg and ffprobe for real media checks, and set `VLENS_TEST_YTDLP=1` to exercise yt-dlp with a loopback server. Frontend tests use stubs, not a logged-in browser. Tests are not shipped. For a private preflight, add `--markers <local-file>` to selfcheck; never commit the marker list.

## AI-generated content notice

AI assisted with the UI, backend, documentation and tests. Verify third-party platform availability and license terms for your own environment.

## License

MIT. See `LICENSE` and the Chinese README for acknowledgements of MIT-licensed upstream projects whose native engines and vendored yt-dlp were adapted.
