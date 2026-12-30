# DSH-Video-downloader-lens-pro — Changelog

All notable changes to `dsh-media-video-downloader-pro` are documented here. Versions follow SemVer.

## 2.3.1

- 适配 B 站当前 CDN/PCDN 主机、端口与路径；保持授权分 P、画质、音轨、字节和标签的严格校验，不自动降档。 / Support current Bilibili CDN/PCDN hosts, ports and paths while keeping strict part, quality, audio, byte and validator checks without silent downgrades.
- 观察阶段未知异常与 worker 启动失败按阶段归类为 `ANALYSIS_FAILED`（或对应安全错误码），不再误报 `DOWNLOAD_FAILED`；失败摘要可在会话内查询，不保留媒体或敏感信息，同轮不自动重试。 / Classify unknown inspection/analysis errors and worker startup failures as `ANALYSIS_FAILED` or the applicable safe code, never `DOWNLOAD_FAILED`; retain a restricted in-session failure summary without media or sensitive data and keep same-round no-retry behavior.
- 仅在 yt-dlp 音轨元数据可核验时提供 MP3 选项，避免单文件缺少音轨信息时显示无法完成的入口；说明切换安装来源后需重启 DSH 并确认实际解析路径。 / Offer MP3 only when yt-dlp audio metadata can be pinned, hiding an unsupported option for direct files with unknown audio metadata; document restarting DSH and confirming the actual resolved path when switching installation sources.

## 2.3.0

- 同名下载分开保存；直链转封装、B 站合流或转 MP3 遇错停止。图集有限并发等候响应，依次校验并保存。 / Keep both files on name collisions. Reject errors during direct remuxing, Bilibili muxing and MP3 conversion. Overlap album requests within a small window and validate and save in order.
- 队列只补传活动项，刷新保留已请求的历史深度。建档限并发，排除工作区别名。断线停止待受理下载，已受理任务独立运行。 / Poll active jobs incrementally, preserve requested history depth, bound indexing concurrency and exclude work-folder aliases. Disconnects stop pending submissions, not accepted jobs.
- 同版精查翻页复用变化结果，每页仍复核原件。部分中等解码量视频免 JIT，保留逐帧与时间戳核对。 / Reuse bounded refinement results across pages while rechecking originals. Avoid JIT for selected mid-sized scans without skipping frames or timestamp checks.

## 2.3.0-rc.11.1

- 「用标题搜索」保留标题标点和 #标签，修复尾部标签截断。 / Preserve title punctuation and hashtags, including trailing tags in long filenames.

## 2.3.0-rc.11

- 「本机下载」与「下载记录」分开显示。新下载和首次扫描的旧媒体独立建档。可分别或同时删除文件和记录。「恢复」优先使用已保存来源，也可按编号推断或按标题搜索。 / Separate local files from persistent records. Index legacy files and finished downloads. Remove files, records or both. Restore using saved sources, ID suggestions or opt-in title search.

## 2.3.0-rc.10.1

- 在 Desktop 0.4.0-rc.2 上核验下载和记录管理。修复同名替换时的过期选择、回收失败重复记录及回收成功误报。删除后键盘焦点回到列表切换按钮。 / Check downloads and history on Desktop 0.4.0-rc.2. Reject stale selections, prevent duplicate records on retry, verify recycling by file handle and restore keyboard focus.

## 2.3.0-rc.10

- 将本地文件与下载来源分开管理。可主动重新解析原作品、按原规格重取、通过摘要重新关联或仅删除记录；旧文件名可用于查找候选。 / Keep local media independent of receipts. Explicitly re-probe and fetch the original selection, relink by digest, forget only the receipt, or look up an old filename.

## 2.3.0-rc.9.1

- 按实际资源取整件，原件和全片索引私有暂存，按需回载，闲置回收缓存。 / Admit complete editions by live resources, stage originals and indexes privately, reload on demand and evict idle cache entries.
- Auto 模式由 DSH 逐次审查，取消插件授权开关和重复审批。 / Rely on DSH per-call Auto review; remove the plugin permission switch and duplicate prompts.

## 2.3.0-rc.9 — local candidate / 本地候选版

- 将已复核的 RC8.2 定为 RC9，运行代码不变。 / Promote reviewed RC8.2 to RC9 without runtime changes.

## 2.3.0-rc.8.2 — local fix candidate / 本地修复候选版

- 抖音保存与观察共用原档下载。没有强 ETag 仍能整件获取，不拼接；观察以本地完整原件摘要固定版本。 / Share Douyin original acquisition. Download without a strong ETag in a single response, never stitching. Bind observation to local digests.
- 宿主自动放行且已有对应授权时，直接取得、全片分析和按需回查。修复分享文本识别和无关事件误撤销。 / Preserve applicable consent through share-text variants, context reminders and unrelated provider updates. No repeat prompts within scope.

## 2.3.0-rc.8.1 — local fix candidate / 本地修复候选版

- 单次调用合并有界取件审批；续额度与当页合并。超限清单短期保留，另次确认不重复解析。 / One bounded approval per operation. Renew with the current page; confirm larger pinned plans separately without re-probing.
- 所有者可主动开启限定会话、模型及新消息直贴链接的自动理解；默认关闭，可撤销。 / Revocable owner opt-in for Auto + ask, scoped to a session, model and fresh direct links. Off by default.
- 同轮识别重复开件及已失败输入。抖音保存和观察共享预检，观察以受控首字节请求补验，仍要求同版。增加脱敏字段诊断与阶段计时。 / Suppress duplicate opens and failed retries. Share Douyin preflight with a bounded first-byte repair and strict observation pins. Report safe diagnostics and timings.

## 2.3.0-rc.8 — local candidate / 本地候选版

- 暂存明确授权时，仅凭强同版证明补一次断流尾段；仍校验整件。 / With staging consent, recover one interrupted tail under a strong version pin and verify the complete object.
- 连续分析增加过程与局部回返线索；`explore` 按已返画面补点，不限制直接回查。 / Index motion phases and local returns; suggest further views without restricting source reads.
- `board` 组合预览，`picks` 按序对照不同框，`concordance` 按时间核对独立来源。 / Optional preview boards, ordered individual crops and time-aligned source inspection.
- 同一有效租约内有限复用验证过的画面，不以预览替换精读。 / Bounded reuse of verified views within the live lease; previews never stand in for originals.

## 2.3.0-rc.7 — local candidate / 本地候选版

- 下载与观察共用取件阶段和已知失败原因；页面错误不冒充权限结论，失败不产生可复用原件。保存前核对原生音视频确切字节数，拒收明显截断的图片。 / Report the acquisition stage and known cause on both paths, distinguish unknown errors from denials, and do not offer a failed transfer for reuse. Check exact native track lengths and reject visibly incomplete image files before committing.
- 加强分 P、选档、流身份与版本锁定；观察和永久保存仍分别授权。增加按能力启用的本机原生平面连续扫描，合并同页同框回查，不跳帧。
- yt-dlp 保存复核二次选流属性，观察核对标称和实际间隔等；覆盖记录增加连续漏段回查。 / Recheck extracted track attributes on save, compare declared and measured cadence on observation, and locate runs of omitted candidate segments.
- 精确保存从预览起绑定；工具使用本会话短期选项而非平台裸 ID，面板引用失效后需重选。观察与保存共用选中流限制标记校验。 / Exact saves require a current preview: session-scoped IDs for tools, valid references for the panel. Both consumers reject restricted selections.
- 复核直链和已补测档位的实际长边、编码与精确帧率，提交前阻止换版；原生访问限制前置。 / Recheck measured video geometry, codec and exact rates before commit. Apply native access restrictions before probing media.
- 图集先核整组详情行，图片保存不再按编号猜地址；过滤受限旁轨及同址别名。 / Check album child rows before media I/O, stop guessing image addresses and exclude restricted sidecars and same-target aliases.
- 在批次和逐页图片审批前，说明宿主可能把附件副本的绝对路径附在图像或卸载占位文字中。 / Image and batch approvals now disclose that the host may add a local attachment path even to an offload placeholder.
- 连续运动与切换复核增加上下文、反色/冲击、构图与局部提示。时间图提供声画相邻、空档补点及可选精简定位；峰值复核按原生分量计费。所有提示均需按同版原件验证。
- 核验部分 AAC 编辑表和 Opus 尾裁，提供逐声道测量或本地估计转写，区分混音抵消与数字静音。提取可核内封文字并标来源，改进长目录、检索和正文续页。不提供原声直投。
- Tighten part, stream and edition checks without merging save and observation consents. Add optional native-plane scanning and group compatible rereads on a page, without sampling away frames.
- Check motion and candidate cuts in context; surface reframing, local, acoustic and temporal clues, gap fillers and optional compact maps. Account for actual components in crop rescoring. Verify all hints against the same originals.
- Verify supported AAC edits and Opus tails; isolate channels for measurement or estimated local ASR. Distinguish mix cancellation, tag verified embedded text and paginate dense text/catalogs. No native audio delivery.

## 2.3.0-rc.6 — local candidate / 本地候选版

- 理解任务可在 `open` 选 `delivery:"task"`：确认本轮、同版、同模型的有限证据范围后按需回查，无需逐页打断。兼容旧逐页模式；不从下载授权推导交付权。切换模型或策略不沿用批次，卸载另询。
- 分离整件取得与本地检查，增加阶段耗时和有限数值诊断。核准整段 206 响应，不接受残片。视频首尾核验与必需全扫复用；修正长 GOP 回查时限、MOV PCM 样本计数、部分 AAC 首尾裁切及偏移音轨的局部回读。
- 画面标签带版本短码，覆盖记录标出最长空档。概览兼顾时域与候选多样性，减少部分重复布局误切，不保证命中所有短镜头。以离线输入验证，不声明线上站点成功率。
- Request `delivery:"task"` to combine staging and a bounded evidence decision for one turn, edition and model. Page mode remains available. Saves do not imply delivery consent; changes to policy or recipient invalidate the batch. Offloading is separate.
- Stage full editions before local checks. Add phase timings and sanitized diagnostics. Accept verified whole-range 206 responses, not fragments. Reuse mandatory video scans for endpoint verification; address long GOP seeks, MOV PCM counts, specific AAC boundary trims and exact reads on drifting clocks.
- Add edition labels and longest visual gaps. Balance temporal gaps and segment diversity; reduce some repeated-layout false cuts. Short segments may still be missed. Offline fixtures do not establish live site success rates.

## 2.3.0-rc.5 — local candidate / 本地候选版

- 下载与观察共用信源入口、候选和版本清单，独立授权。接入抖音视频、静态图集和小红书视频；可核验的解析候选及本会话已保存成品可另行申请观察。清单和实际版本分开标识，缺失项、成品选择范围与原始来源分别记录。线上站点仅用离线响应测试。
- 抖音、小红书视频核对原件长短两边，拒绝单边缩水。通用候选按来源页面和作品标识关联，附件按已核准的完整摘要定位，避免跨站同 ID 或同名附件混淆。
- 暂存自任务启动起最多 24 小时。长片可分批续批读取额度，不重下、不续期、不免除逐页审批。增加 MP3 首尾样本裁切和时钟核验；`highest` 不再把大文件的面板推荐顺序当作抖音原档质量顺序。
- Shared source gateway, candidates and manifests with independent save and observation approvals. Added Douyin video and static album support, Xiaohongshu video, restricted probe handoff and local reuse of completed same-session saves. Catalogs distinguish approval stamps, acquired versions, missing fields, saved selection and origin. Platform responses tested offline only.
- Check both decoded edges against Douyin and Xiaohongshu video declarations. Bind generic sources to the page and extractor ID, and uploads to the resolved full digest, to distinguish works across sites and files with the same name.
- Temporary access expires within 24 hours of job start. Reading allowances can be renewed without refetch, lease extension or skipping page approvals. Verify MP3 boundary trims against decoded timing. `highest` distinguishes an available Douyin original from the sidebar's large-file recommendation.

## 2.3.0-rc.4 — local candidate / 本地候选版

- 真实素材兼容：按解码后的呈现起点处理 MP4 音频的初始填充、编辑列表和被丢弃的前置包；长音轨的尾部核验也能覆盖前置包。声画测量接受不超过约 1 ms、且不是跳变的容器时间戳累计漂移，披露 `ptsDriftSamples` 并保留呈现区间样本数；更大的跳变、重叠或缺失仍拒绝。带透明通道的视频大幅画面保持无损 PNG，不被压成 JPEG。
- 音轨长于画面或画面晚于音轨时，整段取帧只覆盖实际显示区间；仅落在音频前导/尾部的画面请求在审批前返回 `INVALID_VIEW`，不空耗一次交付审批，不改变 `timeline / changes / shots` 的节目时间范围。
- 受控 inbox 源目录或媒体缺失统一返回 `NOT_FOUND`，清单 JSON/UTF-8 损坏返回 `INVALID_INPUT`；路径、链接、摘要和大小校验未放宽。
- Real-media compatibility: honor decoded presentation starts for MP4 audio initial padding, edit lists and discarded preroll packets, including long-track tail probes. Audio measurements disclose bounded PTS drift (`ptsDriftSamples`, about 1 ms at most, not a jump) while retaining presented sample counts; larger gaps, overlaps or missing data still fail. Large views of videos with alpha stay lossless PNG rather than being flattened to JPEG.
- Whole-program frame requests intersect the measured picture interval when audio leads or trails video; picture requests solely in an audio lead-in/tail return `INVALID_VIEW` before approval, without changing program-time map ranges. Missing inbox sources/media classify as `NOT_FOUND` and malformed manifests as `INVALID_INPUT`; path, link, digest and size checks are unchanged.

## 2.3.0-rc.3 — local candidate / 本地候选版

- `video_observe` 取消单版 2 GiB、会话累计 4 GiB、临时区 6 GiB 及固定索引额度，按暂存盘、内存和在途工作分配。取得前后复核，写入中检查余量，按原件与实际解码量调整时限。原件身份、完整分析、交付审批和独立安全限制不变。
- Replace fixed edition, cumulative acquisition, scratch and index budgets with live disk and memory checks, concurrent reservations, byte-bounded local streams and workload-based watchdogs. Original identity checks, full analysis, delivery permissions and independent safety limits remain in force.

## 2.3.0-rc.2 — local candidate / 本地候选版

- 密集噪声时可用 `changes + crop + refine:true + peaks:true`，在首张变化页另列查询区间内裁区原生采样差异最强的六对，不删时间序列，不将强度当作语义。
- Optional `peaks:true` with crop refinement surfaces up to six strong native component differences across the range. This does not remove chronological results or imply semantic salience.

## 2.3.0-rc.1 — local candidate / 本地候选版

- `video_observe.open` 在本机完成逐帧时间和原生分量变化、运动与转场估计、连续音轨测量、字幕与章节时间索引后才就绪。打开更慢、格式及空间校验更严格；核验不完整拒绝整版，不以抽帧补交。图片集按原序查，不伪造视频时轴。
- 新增 `timeline / shots / changes / coverage`，支持原件区域 `refine`、只按帧起点取图、无编号 PNG、独立音轨时间。修正长变帧率、外轨偏移边界、续页范围审批及回收。程序扫描、工具返回、模型理解分开；不增加原生音视频投影或云端服务。
- Local, mandatory frame-clock and native-component scan, motion and transition estimates, continuous audio measurements, caption and chapter index. Slower opening and stricter validation: no partial or sampled fallback. Galleries preserve order without an invented timeline.
- New `timeline / shots / changes / coverage`, crop refinement, frame starts, clean PNGs and track-local audio time. Fix VFR storage, side-track boundaries, continuation disclosure and cleanup. Analysis and delivered evidence are distinct from interpretation. No native A/V delivery or new online service.

## 2.2.0-rc.2 — local candidate / 本地候选版

- `video_observe` 支持可选 640 像素导航预览、按原件引用精读，以及经逐页审批的宿主原生 `image/offload`。后者只针对这次交付的图像，默认关闭，不清除日志或附件。
- 本地转写增加模型文件预检、语种选择、字词时间估计与模型分数。语音识别并非原生听觉，不随包分发权重或自动下载。
- Optional previews and page-scoped native image offload, with original coordinates and reauthorized rereads. No history deletion. Offline speech file preflight, language selection and optional estimated word timings/scores. No native audio, bundled model or automatic download.

## 2.2.0-rc.1 — local candidate / 本地候选版

- `video_observe` 分开审批清单访问、整件暂存和每页交付；按显示时间、原序、区域、章节和字幕引用回读，支持字面查找、声学测量和可选本地转写。无原生音视频交付。新增平台入口仅做离线契约验证。
- `video_lens` 继续处理永久下载。旧 `understand` / `zoom` 仅返回迁移提示，旧清理不会触及新版原件。临时区不进入下载历史，释放不撤回已交给宿主的证据。
- Separate approvals for discovery, full acquisition and each delivery. Inspect a fixed edition with PTS-based reads, crops, literal search, source references, audio measurements or optional offline transcription. No native audio/video projection. Site integrations tested with offline fixtures only. Legacy inspection actions now return migration guidance; saving and old-record cleanup stay separate.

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
