# 视频下载器pro · Video Downloader Pro — Changelog

All notable changes to `dsh-media-video-downloader-pro` are documented here. Versions follow SemVer.

## 2.1.2 - 2026-12-21

- 限制原生请求携带的 Cookie，切换来源时使过期身份和解析结果失效。停止镜像外部 Cookie 文件，退出时断开外部来源，不修改原件。Windows 按当前用户保护登录凭据和代理秘密，其他系统仅保留在内存中。设置不再回显密码。
- 隔离媒体进程的凭据输入和第三方文件回写。恢复浏览器沙箱，使用单次临时资料目录。升级时请同时更新后端和面板，并查看说明中的旧数据处理方式。
- Scope native cookies to the request, invalidate stale identities, and stop mirroring or editing external jars. Protect saved secrets per Windows user or keep them in memory on other platforms. Remove passwords from settings responses, isolate media-tool credentials and use sandboxed, temporary fallback browser profiles. Upgrade the panel and backend together; see the README for legacy state.

## 2.1.1 - 2026-12-21

- 统一插件管理、面板和会话卡片的显示名称。中英文简介改用教程画面、课程音频和图集选图示例，补充 npm 安装命令。下载、解析、账号和存储逻辑不变，无需迁移设置。
- Use 视频下载器pro (Video Downloader Pro) in Plugin Manager, the panel and chat cards. Add matching bilingual examples for inspecting tutorials, saving lectures as MP3 and choosing photos, plus npm installation instructions. The sidebar label, package ID, `video_lens` tool, routes, storage paths and media behavior are unchanged.

## 2.1.0 - 2026-12-20

Upgrade from 2.0.0: requires DSH 0.3.0-rc.2 or later and Node.js 22+. Update the panel and server together. The entire panel API now requires an authenticated, live DSH owner.

- Split the host entry into tool, probe, runtime and panel services. Route every panel request through owner admission, and isolate file access, login and operations. A shared account revision invalidates pending probes and submissions in both interfaces. State queries no longer rewrite credentials. A failed cookie configuration commit restores the previous file.
- Separate queue, history, settings/sign-in and source controls inside the single React bundle. Ignore stale responses and duplicate writes, preserve drafts and queue entries across folder changes, and stop QR polling on manual verification.
- Resolve one immutable download plan for Bilibili, Douyin, Xiaohongshu, yt-dlp, browser fallback and direct streams. Keep legacy quality caps consistent with the executor, reject stale IDs and conflicting selections, and preserve independent artwork on transfer errors. Distinguish Bilibili split tracks from MP3 requirements. Do not assume transcoded dimensions for originals or save browser playlists as video.

### Additional fixes since 2.0.0

- Require DSH authentication and a live owner Peer for the entire sidebar API. Declare the supported Host at top-level `engines.dsh` (DSH 0.3.0-rc.2 or later), not under `dsh.engines`.
- Show sign-in and permission errors in the panel. Keep per-file feedback independent and prevent whole-job retries after any output has been saved.
- Reject incomplete HTTP ranges before replacing a download. Reuse only successfully extracted frames when falling back to a different media source.
- Scope orphan cleanup to the originating DSH home. Keep browser and file Cookie sources mutually exclusive and report the source used by yt-dlp.

## 2.0.0 - 2026-12-19

- Reworked the download panel around locally bundled courtyard artwork, responsive layouts, a keyboard-accessible cover preview, track and stream estimates, file filtering and live byte counts. Surface FFmpeg requirements before starting a job.
- Added session-scoped `status` / `cancel`, bounded frame windows (`startSec`, `endSec`, `maxFrames`), and independent evidence folders. Render contact sheets in one FFmpeg pass per page in the normal case, including single-cell pages.
- Unified jobs, selection validation, transfer cleanup and artwork handling. Fixed portrait quality caps, exact stream selection, cancellation races, failed-transfer file handling and credential forwarding to third-party media. Use structured yt-dlp progress and final-path events.
- Fixed stale queue and settings responses, folder editing, duplicate submissions and retry ownership. Progress is indeterminate while totals are unknown. QR polling is sequential and bounded.
- **Breaking API migration**: reload the panel with the backend. Download plans stay server-side; use `info.ref` and image handles. `/open` now requires a POST JSON body. Tool probe metadata excludes signed links. State and settings writes are serialized and atomic.
- Added isolated media and failure-path tests and a cross-platform archive check. The package allowlist excludes stale Python bytecode (which can embed local paths), cache directories and unused executables.
- Verified on DSH 0.3.0-rc.2: structure and offline suites pass; the vendored yt-dlp, FFmpeg muxing and sheet pipeline run against loopback media. Install from the v2.0.0 GitHub Release assets.

## 1.0.0 - 2026-12-17

**First public release of `dsh-media-video-downloader-pro`** (package name `dsh-media-video-downloader-pro`, panel 「视频下载」, tool `video_lens`).

### Core

- Download-only sidebar panel for DeepSeek Harness: paste a link (or paste a whole share message — the link is extracted automatically), choose download mode (Video / Audio only MP3 on Bilibili & yt-dlp / Skip video), resolution, frame rate and codec, then manage a download queue and history.
- Native engines for Bilibili, Douyin and Xiaohongshu; yt-dlp for other sites; headless browser fallback.
- Native OS folder picker for the save folder (Windows / macOS / Linux implementations), with manual-input fallback. Support for multiple audio tracks, extra audio/MP3, covers, image posts, author avatar.
- Session tool `video_lens`: `probe`, `understand` (timestamped contact sheets), `zoom`, `download` (with `preset` cap and `variantId` exact stream), `list`, `cleanup`.

### Quality controls (user selectable, real platform variants only)

- Primary quality cards grouped by resolution / platform tier; **Advanced options** expose **frame rate** and **codec** with default `Auto (recommended)`. Only values actually returned by the platform (or measured by local ffprobe) are offered; unavailable metadata is shown honestly.
- **Bilibili**: all codec variants per quality tier (AVC / HEVC / AV1) + real `frameRate`; anonymous 480P; logged-in accounts unlock higher tiers (validated with real 1080P HD AVC/HEVC/AV1).
- **Douyin**: `1080P 高清`, `720P 无水印`, and an explicit `原画` (`ratio=default`, labelled with size; default only when ≤1 GB) plus `frameRate` filled by ffprobe. Share pages currently expose only H.264; signed web/app API HEVC/higher-fps ladders remain future work.
- **Xiaohongshu**: keeps every codec at the same resolution (H.264 / H.265 / AV1 / H.266) and adds the platform `originVideoKey` original as an explicit `原画` candidate; fps filled by ffprobe when available.
- **yt-dlp**: expands all distinct fps/codec formats per height (sorted fps↓ → codec compatibility → size↓); mixed muxed/video-only sites keep muxed-only heights instead of dropping a tier.
- Vertical videos use short-side resolution class (1080×1920 → 1080P) for labels and `preset` caps.
- Exact variant selection: unique stable `videoId`s across engines, fail-closed when an explicit selection is missing; `preset` is a true upper bound; multi-variant download filenames include `[resolution fps codec kbps]` (yt-dlp adds `%(format_id)s`) so different variants never overwrite or get skipped.

### Reliability, security, privacy

- `/open` rejects unsafe Windows path characters; `/image` restricted to work dir or registered remote images; `/settings` validates all fields; `/folder-picker` POST-only, one dialog at a time, timeout.
- Temp/output handling: Bilibili mux and MP3 paths write temp then move; canceled/failed downloads do not delete existing final files or leave truncated `.mp4/.mp3`; stream downloads write `.part` then rename.
- ffprobe metadata enrichment runs per candidate concurrently and is optional/best-effort; ffprobe cache invalidates when settings change.
- **Privacy gates**: self-check verifies shipped text contains no local machine paths, personal emails, real cookie values, tokens or private keys; plugin root has no runtime cookies/ttwid/config/browser profile; vendor has no `__pycache__`/`*.pyc`; release archives are scanned with the same checks before publishing. Login state is stored only in runtime `$DSH_HOME/video-lens/` user state.
- Deep privacy audit script (`scripts/privacy-audit.mjs`) with optional local marker list; 4 self-tests verify it detects paths, emails, tokens, private markers, bytecode caches, cookie files and screenshots without echoing sensitive matches.
- Removed all tracked Python bytecode caches and added `.gitignore`/`.npmignore` rules; npm tarball is ~2.8 MB / 1,087 files with no state or test files.

### Verification

- Offline: structure self-check **42** items (including privacy gates), `client-harness`, `client-source` **58**, `regression` **105**, `douyin-quality` **13**, `quality` **39**, `engine-selection` **13** (local HTTP integration), `privacy` **4**, `harness`, `api-harness` — all pass; `npm test` passes.
- Real end-to-end on Windows with DSH 0.3.0-rc.2: YouTube probe + 240P download (Me at the zoo, 744,412 B; Big Buck Bunny 4K60 probe: 8 tiers / 31 candidates / 60fps / VP9 / AV1), logged-in Bilibili 1080P HEVC download (1920×1080, 25 fps, 747,637 bps, 25,357,510 B), Douyin 1080P (1920×1080, 30 fps, 1,099,774 bps) and 720P downloads, Xiaohongshu original (2160×3840 HEVC 59.94 fps, 144 MB) and 720P H.265 (720×1280, 59.94 fps, 1.53 Mbps) downloads.
- DSH compatibility: `dsh.engines.dsh >=0.2.0-rc.2`, verified on DSH `0.3.0-rc.2`.

### Known limitations

- macOS/Linux native folder pickers not executed on this Windows machine; Windows picker tested.
- Douyin HEVC / higher-fps ladders and Bilibili TV/App API modes are not integrated; Bilibili logged-in tiers depend on the account's entitlements.
- YouTube requires network/proxy access to YouTube; HLS-only direct streams remain unsupported.
