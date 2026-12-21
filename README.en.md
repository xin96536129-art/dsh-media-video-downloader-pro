# Video Downloader Pro

Download Bilibili, Douyin and Xiaohongshu videos at your chosen quality, pick individual photos and covers, or save a Bilibili lecture as an MP3. Ask AI in DSH to walk you through a tutorial using timestamped frames.

> **“From 02:10 to 02:40, which menu did they use to change the export settings? Show me a close-up of that frame.”**

Paste the tutorial link and that question into DeepSeek Harness chat. The plugin samples those 30 seconds and lays out the frames in order. The model can zoom in on a button or setting so you don't have to scrub back and forth. For a photo tutorial, try asking “Which picture shows the dimensions?”

## Save just what you need

Open **Video Download** in the sidebar, paste the entire share message and click **Inspect**. Preview the post and make your selection. Nothing is saved to your downloads folder until you click **Start download**.

- **Keep a clear copy.** Pick from the resolutions, frame rates and codecs the source offers. Bilibili also lets you choose an audio track. If your selection expires, the panel asks you to choose again rather than silently switching quality.
- **Listen on your commute.** Choose **Audio only (MP3)** to keep a lecture without storing the video. This requires FFmpeg and an available audio track from Bilibili or a site supported by yt-dlp.
- **Collect reference images.** Only want photos 2 and 5 from a Xiaohongshu post? Select those two thumbnails. You can also save a cover without downloading the video.

Follow each item in **Download queue**. Even in another chat or project, filter **Downloads** by name or file type and click the folder icon to locate a file on disk.

**[npm](https://www.npmjs.com/package/dsh-media-video-downloader-pro) · [Download v2.1.2](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.2/dsh-media-video-downloader-pro-2.1.2.tgz) · [Release notes](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.1.2) · [中文](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/v2.1.2/README.md)**

## Installation

Requires **DSH `>=0.3.0-rc.2` and Node.js `>=22`**. The panel requires DSH owner sign-in. In Desktop, install `dsh-media-video-downloader-pro@2.1.2` in Plugin Manager. If your catalog or mirror still lists an older release, use the GitHub archive above. For a separate Web profile, choose one of these commands:

```bash
# npm
dsh plugin --profile web add dsh-media-video-downloader-pro@2.1.2

# Or use the identical GitHub Release archive
dsh plugin --profile web add https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.2/dsh-media-video-downloader-pro-2.1.2.tgz
```

Update the panel and backend together, restart that instance and refresh the page. The sidebar entry is **Video Download** and the chat tool is `video_lens`. See “Credentials and legacy state” below before upgrading.

### What you need for each task

- **Inspect links.** Bilibili, Douyin and Xiaohongshu have native parsers. Quality and assets depend on the post and your account. For YouTube and other sites, use the bundled yt-dlp module with Python 3.11+ (`py -3` on Windows) or a standalone yt-dlp executable via `ytdlpPath` or PATH. Set proxies and cookies in the plugin; it ignores global yt-dlp configuration.
- **Merge tracks, convert to MP3 or sample frames.** Install `ffmpeg` and `ffprobe` on PATH or set `ffmpegPath` to the executable or its folder. Bilibili tracks can be saved separately without FFmpeg.
- **Ask about a video.** Use a vision-capable model. It inspects sampled frames or numbered gallery images, not continuous playback or an audio transcript. A time range selects frames for analysis; it does not trim the downloaded video.

The archive is about 2.9 MB (11.1 MB unpacked). It has no runtime npm dependencies and does not include Python itself, a browser, FFmpeg or model weights. All sessions and projects share the folder you choose. Only save content you have permission to use.

## Features

### Download panel (Video Download)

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
- **Cookies & sign-in**: switching to a browser (yt-dlp only) or a Cookie file replaces imported cookies and clears the saved Bilibili login. Legacy configurations with both prefer the file and never switch accounts when it goes missing. Signing out disconnects external sources without editing them. It removes only Bilibili rows from pasted imports. Use **Clear all imported cookies** to remove the rest.
- **Proxy**: only the scheme and endpoint are displayed. Leave blank to keep it, enter a complete replacement or clear it to resume system settings. Do not enter secrets directly in the configuration file.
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

### Credentials and legacy state

- On Windows, system PowerShell calls current-user DPAPI for QR sign-ins, pasted cookies and private proxies. Protection failures never fall back to plaintext. Other processes running as the same user may be able to decrypt them. On other platforms or when Node forbids child processes, these values are memory-only; re-enter them after restart. File paths, browser selection and ordinary preferences still persist.
- Legacy plaintext settings and active internal imports migrate on the next successful save, never on a status read. Switching sources, clearing or signing out retires the reserved `cookies.txt` and `ttwid.json` under `$DSH_HOME/video-lens/`. Keep external originals elsewhere. Old `browser-profile/` folders are neither used nor deleted; verify ownership and close related windows before manual removal. If the original Windows account is unavailable, removing `protectedValues` with the host stopped discards all stored secrets. `state-<session>.json` stores per-session records.
- Native requests enforce cookie scope, Secure and expiry. Douyin visitor IDs stay in memory. External jars are read-only. Bundled yt-dlp accepts scoped cookies via stdin; standalone binaries use restricted temporary copies. FFmpeg inputs requiring cookies use a temporary loopback relay that drops credentials on redirects. Browser fallbacks use fresh sandboxed profiles and may require verification again. Third-party tools may pass sensitive arguments to their own children. Crashes or locked files can leave temporary data behind.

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

## Release notes

**2.1.2** fixes cookie scope and account switching. Signing out no longer edits external cookie files, and settings responses no longer include proxy passwords. See “Credentials and legacy state” before upgrading.

**Upgrading from 2.0?** Update the panel and server together. Starting with 2.1 the panel requires DSH owner sign-in. Inspect a link again after switching accounts or saving settings. Active jobs keep their destination. Verifying cookies stops QR sign-in; generate a new QR code to try again.

See the [full changelog](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/CHANGELOG.md).

## AI-generated content notice

AI assisted with the UI, backend, documentation and tests. Verify third-party platform availability and license terms for your own environment.

## License

MIT. See `LICENSE` and the Chinese README for acknowledgements of MIT-licensed upstream projects whose native engines and vendored yt-dlp were adapted.
