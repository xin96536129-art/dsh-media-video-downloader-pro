# 视频下载器pro

在 DSH 里选画质下载 B站、抖音和小红书视频，挑选图集原图和封面，或把 B站课程存成 MP3。看教程时，还能让 AI 对照带时间戳的画面，一步步讲清操作。

> **「帮我看 02:10 到 02:40，他在哪个菜单里改了导出参数？把那一帧放大给我看。」**

把教程链接和这句话一起发到 DeepSeek Harness 对话里。插件会从这 30 秒里抽取画面，按时间排成一张张拼图。AI 可以放大其中一帧，帮你核对按钮名称和参数，不用来回拖进度条。遇到多图教程，也可以直接问「哪张图写了尺寸？」

## 只保存你需要的内容

打开侧栏 **「视频下载」**，直接粘贴整段分享文案，点 **「解析链接」**。先预览，再选择；点 **「开始下载」** 才会保存。

- **留一份清晰的视频**：按来源提供的画质、帧率和编码挑选，B站还能单独选音轨。选中的版本失效时会提示你重新选择，不会自动换成另一档。
- **通勤路上听课程**：选「仅音频（MP3）」，不用再存一份视频。适用于有可用音轨的 B站和 yt-dlp 来源，转 MP3 需要 FFmpeg。
- **收集图片素材**：小红书图集里只喜欢第 2、5 张？在缩略图上勾选这两张就行。也可以只存视频封面，不必下载整条视频。

在 **「下载队列」** 看每项进度。换了对话或项目，仍能在 **「已下载」** 按文件名或格式找回文件，点文件夹图标就能定位到本地目录。

**[npm](https://www.npmjs.com/package/dsh-media-video-downloader-pro) · [下载 v2.1.2 安装包](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.2/dsh-media-video-downloader-pro-2.1.2.tgz) · [版本说明](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.1.2) · [English](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/v2.1.2/README.en.md)**

## 安装

需要 **DSH `>=0.3.0-rc.2` 和 Node.js `>=22`**，面板需以 DSH 所有者身份登录。桌面版请在「插件管理」中安装 `dsh-media-video-downloader-pro@2.1.2`。如果市场或镜像仍显示旧版本，可改用上方 GitHub 安装包。独立 Web profile 可选以下一种方式：

```bash
# npm
dsh plugin --profile web add dsh-media-video-downloader-pro@2.1.2

# 或使用同一份 GitHub Release 安装包
dsh plugin --profile web add https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v2.1.2/dsh-media-video-downloader-pro-2.1.2.tgz
```

同时更新后端和面板，重启对应实例并刷新页面。侧栏入口是「视频下载」，会话工具是 `video_lens`。升级前请阅读下方「凭据与旧数据」。

### 按需准备

- **解析链接**：B站、抖音、小红书有原生解析，画质和素材取决于作品与账号权限。YouTube 等其他站点可用随包的 yt-dlp 模块（需 Python 3.11+，Windows 也查找 `py -3`），或通过 `ytdlpPath` / PATH 使用独立 yt-dlp。代理和 Cookie 请在插件里配置，不读取 yt-dlp 全局配置。
- **合并音画、转 MP3、抽帧**：推荐安装 `ffmpeg` 和 `ffprobe`。`ffmpegPath` 可填可执行文件或所在目录。没有 FFmpeg 时，B站视频与音轨可以分开保存。
- **在对话中看画面**：需支持读图的模型。模型看到的是抽取的画面或图集拼图，不是逐帧回放或语音转写。时间范围用于看画面，不会把下载的视频裁成片段。

安装包约 2.9 MB，解包约 11.1 MB。无额外运行时 npm 依赖，不含 Python 解释器、浏览器、FFmpeg 或模型。文件保存在你选择的目录，各会话和项目共享。请只保存有权使用的内容。

---

## 工具：`video_lens`

| action | 说明 |
|---|---|
| `probe` | 只解析元数据与素材列表（不下载）。返回标题、作者、时长、平台、画质档位、音轨、封面、图文图片等 |
| `understand` | **视频**：按时间轴抽帧拼宫格；**图文**：下载原图拼带编号宫格。返回图片路径，交给 `read_image` 读 |
| `zoom` | 放大某张宫格的某一格，修正小字误读；图文模式下放大对应原图 |
| `download` | 启动异步下载，返回 `jobId`；此时尚未确认保存 |
| `status` | 传本会话的 `jobId` 查看状态、已保存文件和失败原因 |
| `cancel` | 传 `jobId` 请求取消；等待状态变为 `canceled`，已经完成的文件不会被回删 |
| `list` | 本会话已理解的内容 |
| `cleanup` | 清理本会话理解的临时文件（并顺带清理过期记录） |

只想看内容：`probe` → `understand` → `read_image`，需要时再 `zoom`。明确要求保存时直接 `download` 即可；要挑画质或音轨，先 `probe`。`list` 不是下载队列。

```json
{"action":"understand","url":"https://example.org/video","startSec":30,"endSec":60,"maxFrames":9}
```

`{"action":"status","jobId":"上次返回的 ID"}`：`running` 表示进行中，`done` 后还要看 `partial`（部分成功），`error` 表示失败。`ok` 表示查询是否成功。任务存在当前进程内，已结束的最多保留 50 条、最长 24 小时；重启后请查面板「已下载」。

### download 的参数

- `preset`：`highest`（默认）/ `fhd`（≤1080）/ `hd`（≤720）/ `sd`（≤480）
- `variantId`：可选精确流 ID（`probe` 的 `qualityJson[].id` / `assets.videos[].id`）；用于下载指定变体（如抖音 4K 原画、B站 60fps HEVC），优先于 `preset`
- `preset` 是上限：`fhd`/`hd`/`sd` 找不到不高于上限的档位会报错，不再静默升级；`highest` 取推荐顺序首项
- `mode`：`video`（默认）/ `audio`（仅下载音频 MP3；**仅 B站 / yt-dlp** 支持）
- `cover: true`：同时保存封面
- `audioId`：B站音轨 id（见 `probe` 的 `assets.audios[].id`），不填用最高音质
- 也支持 `streamUrl`（+ `audioUrl`）直链下载/合并；`url` 与 `streamUrl` 至少给一个

### understand 返回什么

**视频**：宫格图片路径（默认每页最多 9 格，按横竖比例排版）+ 绝对时间轴 + `videoId`。缺字体或 FFmpeg 文字滤镜时保留图片和独立时间轴。
**图文**：宫格图片路径（每格标 `#1`、`#2`…）+ 原始图片路径列表 + 原文描述 + `videoId`。

`startSec` / `endSec` 指定秒数区间，支持小数；取样点在每段中部。默认根据时长取约 6–50 帧，也可指定 `intervalSec`。`maxFrames` 限制本次帧数（不能超过配置上限，默认 120），超过预算时均匀稀疏取样。没有已知时长和终点时只尝试起点。每次理解分配独立 ID 和目录，同一链接、分 P 或多个会话均不复用旧帧。

---

## 侧栏面板（只做下载）

入口：侧栏「视频下载」。面板只做下载；想让 AI 理解内容，请在会话里用 `video_lens`。

- **砂岩庭院**：插画随包提供宽、窄两种构图，不用外部字体和图床。文字和控件结合 DSH 主题自动适配明暗。解析后画幅收起，给作品让出空间。
- **按面板宽度布局**：大于 900px 时左选素材、右看队列和历史；其余宽度为单栏。选择区底部保留摘要与「开始下载」。
- **状态**：空态引导、解析骨架、解析失败（完整错误 + 重试）、提交中/成功/失败、队列/历史骨架与错误重试、行内错误、图片加载失败占位、`prefers-reduced-motion`。
- **无障碍**：原生 radio/checkbox、可见 label、`radiogroup`、焦点环、`aria-describedby`、`aria-live`、`role=progressbar/alert/status`；界面文案支持 `zh` / `en`（`ctx.locale`，带中文兜底）。

### 使用流程

1. 粘贴视频/图文链接或整段分享文案，点 **解析链接** 或按 Enter。输入框下方可「更改」保存目录。取消系统目录选择器不改设置；不支持时可手动输入。
2. 作品卡显示标题、作者、时长、来源和类型。点击封面看大图，按 Esc 关闭并返回原焦点。
3. 选择素材（默认「视频」模式）：
   - **下载方式**：按来源显示 `视频` / `仅音频（MP3）` / `仅图片`。仅 B 站与 yt-dlp 有可用音轨时提供「仅音频」。图文作品直接选择图片。
   - **视频画质**：按分辨率或平台档位分组，首项默认选中，超过 6 组自动折叠。「高级选项」提供来源实际可用的帧率和编码。`≈` 是所选流的估计大小（来源体积或码率 × 时长），不含额外音轨和图片，不代表最终文件大小；未知时不显示。
   - **音轨**：B 站可选随视频合并的音轨，勾选另存后才出现转 MP3 选项。未找到 FFmpeg 时，B 站视频和音频分开保存；MP3 和需要合流的 yt-dlp 档位会提示并阻止提交。
   - **图文图片**：缩略图多选，支持全选 / 清空；先显示 12 张，可展开全部。
   - **附加素材**：封面多选、作者头像。
4. 底部摘要和提交使用同一份选择，切回视频会恢复先前的偏好。未选素材时不可提交。
5. 「下载队列」显示接收字节和逐项结果。总量未知或正在合流时不显示虚假的 100%。部分成功不会整单重下。
6. 「已下载」按今天、昨天和更早分组，可在本次载入的最多 200 条记录中按文件名或扩展名筛选，按 Esc 清空。首次展示 60 条；点文件夹图标定位文件。不同文件可同时定位，进度和失败原因按行显示。

### 设置页

点击 Header 右上「设置」进入（面板内子视图，不弹窗）；「返回下载」回到工作台。窄屏自动堆叠。

- **保存与网络**：保存目录（必填绝对路径）、代理（显示 系统代理 / 在线 / 未监听 / 未配置）、Cookie 文件（Netscape 格式，支持 `#HttpOnly_` 行）；逐行保存，保存后行内显示「已保存」，出错在顶部显示 `role=alert` 错误并把字段标红。
- **Cookie 与登录**：切换到外部文件或浏览器（仅 yt-dlp）会替换导入内容、清除原 B 站登录。旧配置同时指定两者时文件优先，文件丢失不回退到浏览器。退出会断开外部来源，不修改原件；对粘贴导入的多站 Cookie 仅移除 B 站行。需要全部移除时选「清空所有已导入的 Cookie」。
- **代理**：仅显示协议和端点。输入框留空不改，替换时填完整地址；「清除代理」会恢复系统代理。不要把密码直接写在配置文件里。
- **引擎状态**：yt-dlp 版本、ffmpeg 是否就绪与路径。
- 高级参数（`maxFrames`、`minFrames`、`sheetCanvas`、`sheetCells`、`jpegQuality`、`workTtlHours`、`ffmpegPath`、`ytdlpPath`、`browserPath` 等）继续保存在 `$DSH_HOME/video-lens/config.json`，不放进面板。

非敏感配置示例（`$DSH_HOME/video-lens/config.json`）：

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

---

## 多平台引擎

| 平台 / 来源 | 解析方式 | 登录 | 可选素材 |
|---|---|---|---|
| B 站 | 原生（WBI 签名 + DASH） | 匿名 ≤480P；高清需登录 | 视频多画质、独立音轨（可转 MP3）、封面、头像 |
| 抖音 | 原生（移动端分享页 SSR + 匿名 `ttwid`） | 免登录 | 无水印视频、封面、图文图集、头像 |
| 小红书 | 原生（分享页 SSR + 链接自带 `xsec_token`） | 免登录 | 视频多档、图文原图、封面、头像 |
| YouTube / TikTok / 微博等 | yt-dlp（内置 vendor，1000+ 站点） | 视站点而定（可配 Cookie） | 画质档位、封面、音频 (MP3) |
| 其它 / 兜底 | 无头 Chrome/Edge（CDP 监听页面请求） | 视站点而定 | 视频、图片、封面 |

分流顺序：原生引擎（B站/抖音/小红书）→ yt-dlp → 无头浏览器兜底。
- 原生引擎解析不到可下载素材时会继续走 yt-dlp / 浏览器，不会“probe 成功但无素材”。
- yt-dlp 对直链/部分通用页面只给顶层直链时，补一条「原画」档位，并用 ffprobe 补时长与分辨率。
- 浏览器兜底源无时长时，`understand` 会用 ffprobe 对直链补时长后再规划抽帧；HLS（m3u8）直链暂不支持下载（会明确报错）。

### 凭据与旧数据

- Windows 通过系统 PowerShell 调用当前用户 DPAPI，保护扫码登录、粘贴的 Cookie 和含身份或令牌的代理。保护失败不写明文。同一系统用户下的其他程序仍可能解密。其他系统或 Node 禁止子进程时只保存在内存，重启后需重新输入。外部文件路径、浏览器选择和普通设置仍会保存。
- 旧版明文配置及其正在使用的内部 `cookies.txt` 在下一次成功保存时迁移，仅读取状态不会改写。切换来源、清空或退出后清理插件数据目录 `$DSH_HOME/video-lens/` 中保留的 `cookies.txt` 和 `ttwid.json`，不要把源文件放在这两个位置。旧 `browser-profile/` 不再使用，也不会代删；如需移除，请先关闭相关窗口并确认归属。跨账户迁移无法解密时，请用原账户清空凭据；若决定放弃全部已存秘密，可停机后移除配置中的 `protectedValues` 字段。
- 原生请求按主机、路径、安全标记和到期时间选用 Cookie。抖音匿名标识仅驻留内存。外部 Cookie 文件只读；内置 yt-dlp 通过标准输入接收筛选后的 Cookie，独立版使用限权临时副本。含 Cookie 的 FFmpeg 输入通过本机回环临时转发，不向跳转目标转发登录头。浏览器兜底使用默认沙箱和单次临时目录，可能需要重新验证。第三方程序自行启动的进程仍可能显示敏感参数，异常断电或文件占用也可能留下临时文件。
- `state-<session>.json` 保存各会话的理解记录；没有会话时用 `state-default.json`。

临时工作目录：系统临时目录下的 `dsh-media-video-downloader-pro/vlens-<UUID>/`。理解记录不保存源链接。

### 临时文件清理

- `workTtlHours`（默认 24，0 关闭自动清理）：启动时清理过期理解记录。只清理归属明确且无其他引用的目录。不同 `DSH_HOME` 共用临时根时，孤儿目录必须有匹配的归属标记才会被清理。旧版有记录的目录仍可访问。
- 直链或代理片抽帧失败、取消或生成空文件时，不把该帧交给补帧或拼图流程。直传下载只接受覆盖完整资源且字节数吻合的 HTTP 206 响应。
- `cleanup`：手动清理本会话，传 `videoId` 表示保留该条；指定的 ID 不存在则不清理。跳过正在使用的目录，损坏的 JSON 不会被空配置覆盖。
- 下载先写同目录 `.part` 临时文件，**完整成功后才替换目标文件**；失败/取消只清掉本次 `.part` 与 bili/yt-dlp 临时文件，**不会删除/覆盖已有的旧成品**；浏览器下载取消后若未产出任何文件会删掉空目录。

---

## HTTP 路由（同源，面板使用）

整个 `/api/video-lens/` 前缀使用 DSH `auth: required`，由宿主检查凭据和请求来源。只有有效的 DSH 所有者（owner）能访问，包括历史、图片和设置。收到 401 请重新登录 DSH；收到 403 请核对身份和页面来源。视频站点 Cookie 不用于登录 DSH。

`state`、`probe`、`download`、`cancel`、`jobs`、`history`、`settings`、`image`、`open`、`folder-picker`、`understand`、`zoom`、`list`、`cleanup`，
登录相关：`login`、`logout`、`login/status`、`login/browser`、`login/cookies`、`qr/start`、`qr/poll`。

- `/jobs` 返回引擎统一任务表（最新在前），`/cancel` 可取消原生 / yt-dlp / 浏览器任务。
- `POST /probe` 返回展示字段和短期 `info.ref`。`POST /download` 传 `{url,info:{ref},pick}`，过期会重新解析，服务端不信任客户端提供的媒体地址。引用最多 50 个、有效期 10 分钟；设置和登录变化后作废。
- `/image?p=` 只读工作目录内的图片；`/image?url=` 接收解析返回的图片引用，不接受任意网址。远程图片限 32 MiB 并检查文件头。
- **接口变更**：`POST /open` 使用 JSON `{"path":"绝对路径"}`，拒绝旧 GET。只允许定位保存目录或工作目录内已存在的路径，同时检查真实路径。更新时请一并刷新面板。写操作要求 POST，带参数的 JSON 请求体上限 1 MiB。

任务模型：引擎统一 `items[]`，每项含 `kind / label / status / file / parts[](received,total)`。全部失败为 `error`；已有成品后其他步骤失败为 `done` 且 `partial: true`，不允许整单重试；取消仍为 `canceled`。

---

## 已知限制

- **B 站**：匿名最高 480P；1080P 需要登录（设置 → 扫码登录）
- **抖音**：匿名标识 `ttwid` 约 7 天需重签（自动处理）；图集为平台下发版本。画质档为 `1080P 高清` / `720P 无水印`，平台返回 4K 源时还有 `4K 原画`（`ratio=default`，可能非常大，例如近 10GB，需手动选择）。fps 在有 ffprobe 时读取流头补真实值；分享页只有 H.264 单编码，HEVC/高帧率多码率阶梯（需签名 Web/App 接口）暂未接入
- **小红书**：链接必须带有效 `xsec_token`；无令牌时退回浏览器读取（较慢，可能被风控）；现在保留同分辨率全部编码（H.264/H.265/AV1/H.266）并优先提供 `originVideoKey` 原画档；fps 用 ffprobe 补（若平台/ffprobe 提供）。仍受平台 Cookie/风控影响，高画质可能需要登录 Cookie
- **代理**：yt-dlp 按配置/系统代理；原生引擎与浏览器下载走 Node `fetch`，**不自动走系统代理**（B 站图片/头像在配置代理时会走 curl）
- **浏览器 Cookie**：Chrome 127+ 的 App-Bound Encryption 会导致直读失败，请改用 cookies.txt 或导出文件；该选项只影响 yt-dlp
- **浏览器兜底**：TikTok / 快手 / Instagram 等依赖页面自身回吐媒体地址，未逐个实测；浏览器通道不把 HLS / DASH 清单（m3u8、mpd）当作视频保存。页面改版或平台限制可能导致无法解析。
- **小红书画质上限**：只按实测原画尺寸判断是否满足预设。尺寸未知时可用 `highest` 或明确指定 `xhs:origin`，不借用转码档尺寸。
- **纯音频 yt-dlp 源**：使用 `download` + `mode:"audio"`。转 MP3 需要 FFmpeg。yt-dlp 的视频与额外 MP3 需分两次提交；`audioUrl` 仅用于搭配 `streamUrl` 的直链合流。
- **仅图片**：有封面、图文图片或头像时才出现此项，至少勾选一种才可提交。
- **重试范围**：当前面板内存最多保留 50 份请求。已完成、已移出队列、刷新或关闭面板后不再保留；原变体失效需重新选择。
- **界面语言**：面板文案提供 `zh` / `en` 两套；宿主报错信息仍以中文返回为主
- **工具级取消**：`video_lens` 已把 DSH 传入的 `exec.signal` 透传给 yt-dlp / ffmpeg 抽帧 / 直链下载 / 浏览器探测；原生平台（B站/抖音/小红书）的 HTTP 探测请求本身无逐请求 abort，取消会在当前请求返回后生效（单请求超时 15–20s）
- **宫格小字**：极小字号可能误读，用 `zoom` 放大后再读
- **YouTube**：在无代理网络下可能被重置连接；请配置代理或 cookies 后重试

---

## 测试

- 完整源码运行 `node scripts/selfcheck.mjs --tests`（结构、隐私和回归），或 `npm test`（仅离线回归）。每个测试脚本用独立临时目录和子进程，自动发现 `test/*.test.mjs`，覆盖队列竞态、选流、合流、取消、隐私、清理和 HTTP 边界。
- 安装 FFmpeg 和 ffprobe 后会用合成视频、回环 HTTP 测试时间窗、拼图、放大和成品音视频轨。设置环境变量 `VLENS_TEST_YTDLP=1` 可另测真实 yt-dlp 的回环下载。前端测试使用替身，不代替登录页面与真实浏览器验收。
- 安装包不包含测试目录；解包后运行 `node scripts/selfcheck.mjs`。缺失测试时显式 `--tests` 会失败，不会当作通过。
- `node scripts/privacy-audit.mjs <dir> --markers <本机私有标识清单>`：发布前深度隐私审计（可在解包后的 tgz/zip 和源码目录上运行）；不把私有标识写入仓库。
- `harness.mjs` / `api-harness.mjs` 会设置 `VLENS_NO_AUTOPRUNE=1`，避免带真实 `DSH_HOME` 做长冒烟时触发启动清理；测试可分别用 `VLENS_WORK_DIR` 隔离工作目录。

---

## 更新日志

**2.1.2** 修复 Cookie 作用域和身份切换问题，退出时不再改写外部 Cookie 文件，设置不再回显代理密码。升级时请查看「凭据与旧数据」。

**从 2.0 升级**：请同时更新后端和面板。2.1 起面板要求 DSH 所有者登录。切换账号或保存设置后，旧预览需要重新解析，已启动的任务仍保存到原目录。手动验证 Cookie 会停止扫码；如需扫码，请重新生成二维码。

更多变化见 [完整更新日志](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/CHANGELOG.md)。

---

## 致谢（MIT 开源来源）

- 原生引擎（B站 / 抖音 / 小红书 / 二维码）移植自 [dsh-media-downloader](https://github.com/lohana20061023-29/dsh-media-downloader)（MIT）
- 浏览器采集模块移植自 [dsh-media-grabber](https://www.npmjs.com/package/dsh-media-grabber)（MIT）
- yt-dlp 封装思路与 vendored yt-dlp 来自 [dsh-yt-downloader](https://github.com/stallenlu/dsh-yt-downloader)（MIT）

## AI 生成声明

本插件的界面、业务代码、文档与测试有 AI 辅助参与。使用者应对照自身环境验证第三方平台可用性与许可条款。

## 许可

MIT
