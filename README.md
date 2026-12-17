# dsh-media-video-downloader-pro（视频下载）

一个 DSH 插件：**视频 / 图文的理解与下载**。

- 会话工具 `video_lens`：**先理解、再决定要不要下载**（抽帧 → 宫格 → 模型读图；图文作品下载原图拼宫格）。
- 侧栏面板「视频下载」：**只做下载**。默认沿用上一版的权重：先「下载方式」，视频模式下画质大卡片紧随其后。蓝白配色 Quiet Workbench：宽屏左解析/选择素材 + 右队列/已下载，窄屏自动单栏；保存路径可在「已下载」卡片内点「更改」通过系统文件夹选择器直接选择。
- 下载文件写到普通目录，**所有会话、所有项目共享**；历史列表直接扫描该目录。

当前版本：1.0.0

---

## 安装

从 GitHub 安装（推荐）：

```bash
# 从公开仓库安装
dsh plugin --profile desktop add github:xin96536129-art/dsh-media-video-downloader-pro

# 或使用 GitHub Release 的预构建包
dsh plugin --profile desktop add https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/download/v1.0.0/dsh-media-video-downloader-pro-1.0.0.tgz

# 本地开发：直接链接仓库目录
dsh plugin --profile desktop add ./dsh-media-video-downloader-pro
```

改完源码后**需要重启 DSH**（宿主会缓存插件模块）；`client.js` 改动刷新页面即可。

前置：系统 PATH 有 `ffmpeg`（也可在配置里用 `ffmpegPath` 指定，**填可执行文件或所在目录都行**）。yt-dlp 已随插件打包在 `vendor/`（通过 `PYTHONPATH` 调 `python -m yt_dlp`，需要系统有 Python 3），不需要另外安装。

---

## 工具：`video_lens`

| action | 说明 |
|---|---|
| `probe` | 只解析元数据与素材列表（不下载）。返回标题、作者、时长、平台、画质档位、音轨、封面、图文图片等 |
| `understand` | **视频**：按时间轴抽帧拼宫格；**图文**：下载原图拼带编号宫格。返回图片路径，交给 `read_image` 读 |
| `zoom` | 放大某张宫格的某一格，修正小字误读；图文模式下放大对应原图 |
| `download` | **异步**开始下载任务，返回 `jobId`（可在侧栏看进度/取消） |
| `list` | 本会话已理解的内容 |
| `cleanup` | 清理本会话理解的临时文件（并顺带清理过期记录） |

推荐顺序：`probe` → `understand` → `read_image` → 用户决定 → `download`。

### download 的参数

- `preset`：`highest`（默认）/ `fhd`（≤1080）/ `hd`（≤720）/ `sd`（≤480）
- `variantId`：可选精确流 ID（`probe` 的 `qualityJson[].id` / `assets.videos[].id`）；用于下载指定变体（如抖音 4K 原画、B站 60fps HEVC），优先于 `preset`
- `preset` 是上限：`fhd`/`hd`/`sd` 找不到不高于上限的档位会报错，不再静默升级；`highest` 取推荐顺序首项
- `mode`：`video`（默认）/ `audio`（仅下载音频 MP3；**仅 B站 / yt-dlp** 支持）
- `cover: true`：同时保存封面
- `audioId`：B站音轨 id（见 `probe` 的 `assets.audios[].id`），不填用最高音质
- 也支持 `streamUrl`（+ `audioUrl`）直链下载/合并；`url` 与 `streamUrl` 至少给一个

### understand 返回什么

**视频**：宫格图片路径（3×3，左上角烧 `MM:SS` 时间戳）+ 时间轴 + `videoId`。
**图文**：宫格图片路径（每格标 `#1`、`#2`…）+ 原始图片路径列表 + 原文描述 + `videoId`。

抽帧参数：默认按视频时长自适应（约 `duration/50` 秒一帧），最少 6 帧、最多 120 帧；`intervalSec` 可手工指定间隔。
B站多 P 的 `videoId` 带 `-pN` 后缀，各 P 的工作目录互不混用。

---

## 侧栏面板（只做下载）

入口：侧栏「视频下载」。面板只做下载；想让 AI 理解内容，请在会话里用 `video_lens`。

界面是面板内工作台，不弹窗：

- **宽屏（≥900px）双栏**：左栏 = 解析链接 → 作品卡 → 选择素材 → 底部操作条（sticky）；右栏 = 下载队列 + 已下载。
- **窄屏（<900px）单栏**：依次为工作区、队列/已下载；已选摘要 +「开始下载」保持贴底可见。
- **主题**：颜色全部走 DSH 主题 token（`--dsw-alias-*`），自动适配明/暗；主色取宿主蓝色语义 token，卡片/输入/边框按主题自适应，无硬编码颜色。
- **状态**：空态引导、解析骨架、解析失败（完整错误 + 重试）、提交中/成功/失败、队列/历史骨架与错误重试、行内错误、图片加载失败占位、`prefers-reduced-motion`。
- **无障碍**：原生 radio/checkbox、可见 label、`radiogroup`、焦点环、`aria-describedby`、`aria-live`、`role=progressbar/alert/status`；界面文案支持 `zh` / `en`（`ctx.locale`，带中文兜底）。

### 使用流程

1. 粘贴视频/图文链接 → **解析**（也可按 Enter；输入框有清空按钮）。解析失败会在输入框下方显示错误卡，可重试或查看完整错误。
2. 作品卡显示封面、标题（最多 3 行）、作者、时长、来源、类型（视频 / 图文 / 纯音频）。
3. 选择素材（默认「视频」模式）：
   - **下载方式（第一权重）**：选择器顶部为 `视频` / `仅音频（MP3）` / `不下载视频` 三段选择。仅 B站、yt-dlp 提供「仅音频」；「不下载视频」只在来源有封面 / 图片 / 头像时出现；纯音频 yt-dlp 源这里只显示音频说明；图文作品没有该区块（步骤 2 自动变为「选择图文图片」）。
- **视频画质**（视频模式）：主卡按分辨率/平台档位分组（如 `480P 清晰`、`1080P 高清`，同组不同帧率/编码只显示一张卡），显示推荐/会员标记与默认候选的帧率/编码；首项默认选中（推荐档位），超过 6 组自动折叠。主卡下方的 **「高级选项」** 提供 **帧率** 与 **编码** 下拉：默认「自动（推荐）」，可选值全部来自平台真实返回的候选（B站 AVC/HEVC/AV1 + `frameRate`，yt-dlp 全 `fps`/codec 组合，小红书多编码，抖音 `1080P/720P/原画` + ffprobe 探测 fps）；平台未提供元数据时明确显示不可用。抖音 `原画` 标签带体积；≤1GB 时默认选中，超过 1GB 时仍可选但不默认。
   - **音轨**（B站等）：下拉选择音轨；视频模式下可另存一份音轨 / 转 MP3（转 MP3 依赖另存音轨）；仅音频模式固定转 MP3，缺 ffmpeg 时提示可能保存为 M4A。
   - **图文图片**：缩略图多选，支持全选 / 清空；先显示 12 张，可展开全部。
   - **附加素材**：封面多选、作者头像。
   - 切换到「仅音频」或「不下载视频」时，顶部选择保持选中并显示对应提示；切回「视频」即恢复画质与之前的音轨/画质选择。
4. 底部操作条实时显示「已选：…」摘要与主按钮；没有选择时按钮禁用并提示。提交成功显示「已加入下载队列」，并刷新队列与已下载。
5. 右侧「下载队列」：运行中显示进度（有 total 时百分比，无 total 时不确定态；`muxing` 显示「合并中…」）；可「取消」；完成后显示逐项摘要，超过 3 项可折叠明细；失败可「重试」最近一次提交（复用原 url/info/pick）；全部失败任务显示「失败」而不是「完成」。
6. 右侧「已下载」：按 今天 / 昨天 / 更早 分组，显示类型图标、大小、相对时间（子目录会作为次要信息显示）；「打开」在资源管理器中定位并**选中**该文件；首次展示 60 条，可「显示更多」。卡片底部显示当前保存目录，点「更改」会**弹出系统文件夹选择器**（Windows 为资源管理器风格的 IFileOpenDialog，可新建文件夹、切换磁盘）选择新路径；选中后自动保存并重新扫描「已下载」，取消则不改动。系统不支持选择器时自动回退为卡片内手动输入。

### 设置页

点击 Header 右上「设置」进入（面板内子视图，不弹窗）；「返回下载」回到工作台。窄屏自动堆叠。

- **保存与网络**：保存目录（必填绝对路径）、代理（显示 系统代理 / 在线 / 未监听 / 未配置）、Cookie 文件（Netscape 格式，支持 `#HttpOnly_` 行）；逐行保存，保存后行内显示「已保存」，出错在顶部显示 `role=alert` 错误并把字段标红。
- **Cookie 与登录**：从浏览器读取 Cookie（`--cookies-from-browser`，**仅对 yt-dlp 生效**，切换会清空 Cookie 文件设置）；B 站账号状态、扫码登录（二维码按需展开；过期停止轮询并可重新生成）、粘贴 Cookie、退出登录（同时清掉 cookies 文件里 B 站域 Cookie）。
- **引擎状态**：yt-dlp 版本、ffmpeg 是否就绪与路径。
- 高级参数（`maxFrames`、`minFrames`、`sheetCanvas`、`sheetCells`、`jpegQuality`、`workTtlHours`、`ffmpegPath`、`ytdlpPath`、`browserPath` 等）继续保存在 `$DSH_HOME/video-lens/config.json`，不放进面板。

示例（`$DSH_HOME/video-lens/config.json`，面板里能改的保存目录/代理/Cookie 也可直接写这里）：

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

状态与登录数据隔离在 `$DSH_HOME/video-lens/`：
- `config.json` 配置
- `cookies.txt`（Netscape 格式，供引擎/yt-dlp 使用；`cookiesFile` 指向的文件会同步到这里）
- `ttwid.json`（抖音匿名访客标识，缓存 7 天）
- `browser-profile/`（小红书兜底浏览器的独立 profile）
- `state-<session>.json`（各会话的理解记录；会话 id 来自 DSH 的 `ToolRunContext.agent.session.id`，无会话路径（如面板 HTTP）退回 `state-default.json`）

临时工作目录：系统临时目录下的 `dsh-media-video-downloader-pro/<platform-id>/`。

### 临时文件清理

- `workTtlHours`（默认 24，0 表示关闭自动清理）：DSH 启动后按 TTL 清理所有会话的过期理解记录/工作目录，以及没有 state 引用的孤儿目录。
- `cleanup`：删除本会话的工作目录与 state 记录；若 state 清空会直接删掉 `state-<session>.json`。
- 下载先写同目录 `.part` 临时文件，**完整成功后才替换目标文件**；失败/取消只清掉本次 `.part` 与 bili/yt-dlp 临时文件，**不会删除/覆盖已有的旧成品**；浏览器下载取消后若未产出任何文件会删掉空目录。

---

## HTTP 路由（同源，面板使用）

`/api/video-lens/` 下：

`state`、`probe`、`download`、`cancel`、`jobs`、`history`、`settings`、`image`、`open`、
登录相关：`login`、`logout`、`login/status`、`login/browser`、`login/cookies`、`qr/start`、`qr/poll`。

- `/jobs` 返回引擎统一任务表（最新在前），`/cancel` 可取消原生 / yt-dlp / 浏览器任务。
- `/image?p=` 仅允许插件工作目录内的本地**文件**（按扩展名返回正确 MIME）；`/image?url=` 仅允许本进程已注册的远程图片（并按文件头校验图片类型，防 SSRF/HTML 代理）。
- `/open` 仅允许打开保存目录与工作目录内的路径，且路径必须存在；Windows 下用单参数 `/select,"<绝对路径>"`（`windowsVerbatimArguments`）真正选中文件。

任务模型：引擎统一 `items[]`，每项含 `kind / label / status / file / parts[](received,total)`；全部条目失败时任务状态为 `error`（不是 `done`）。

---

## 已知限制

- **B 站**：匿名最高 480P；1080P 需要登录（设置 → 扫码登录）
- **抖音**：匿名标识 `ttwid` 约 7 天需重签（自动处理）；图集为平台下发版本。画质档为 `1080P 高清` / `720P 无水印`，平台返回 4K 源时还有 `4K 原画`（`ratio=default`，可能非常大，例如近 10GB，需手动选择）。fps 在有 ffprobe 时读取流头补真实值；分享页只有 H.264 单编码，HEVC/高帧率多码率阶梯（需签名 Web/App 接口）暂未接入
- **小红书**：链接必须带有效 `xsec_token`；无令牌时退回浏览器读取（较慢，可能被风控）；现在保留同分辨率全部编码（H.264/H.265/AV1/H.266）并优先提供 `originVideoKey` 原画档；fps 用 ffprobe 补（若平台/ffprobe 提供）。仍受平台 Cookie/风控影响，高画质可能需要登录 Cookie
- **代理**：yt-dlp 按配置/系统代理；原生引擎与浏览器下载走 Node `fetch`，**不自动走系统代理**（B 站图片/头像在配置代理时会走 curl）
- **浏览器 Cookie**：Chrome 127+ 的 App-Bound Encryption 会导致直读失败，请改用 cookies.txt 或导出文件；该选项只影响 yt-dlp
- **浏览器兜底**：TikTok / 快手 / Instagram 等依赖页面自身回吐媒体地址，未逐个实测；HLS（m3u8）直链不支持下载；页面改版/风控时可能抓不到
- **纯音频 yt-dlp 源**（SoundCloud / 播客等无视频轨的站点）：`probe` 会识别为纯音频；工具用 `download` + `mode:"audio"`，面板会直接提示并按音频下载（不显示画质/音轨选择）。转 MP3 依赖 ffmpeg，缺失时可能保存为源音频格式/M4A
- **不下载视频**：视频作品可在顶部「下载方式」切到「不下载视频」，只保留封面 / 图文图片 / 头像（必须至少勾选一项附加素材，否则「开始下载」禁用）；来源没有封面/图片/头像时不出现该选项。工具 `download` 仍默认下载一个视频画质，或传 `mode:"audio"` 仅下音频
- **重试范围**：面板「重试」只对**最近一次提交**的失败任务开放（复用该次 url/info/pick）；更早的失败任务请重新解析或重新选择
- **界面语言**：面板文案提供 `zh` / `en` 两套；宿主报错信息仍以中文返回为主
- **工具级取消**：`video_lens` 已把 DSH 传入的 `exec.signal` 透传给 yt-dlp / ffmpeg 抽帧 / 直链下载 / 浏览器探测；原生平台（B站/抖音/小红书）的 HTTP 探测请求本身无逐请求 abort，取消会在当前请求返回后生效（单请求超时 15–20s）
- **宫格小字**：极小字号可能误读，用 `zoom` 放大后再读
- **YouTube**：在无代理网络下可能被重置连接；请配置代理或 cookies 后重试

---

## 测试

- `node test/harness.mjs` / `api-harness.mjs`：宿主工具注册与动作冒烟（离线）。
- `node test/client-harness.mjs`：前端 bundle 加载与两个 slot 注册的最小 React 桩冒烟。
- `node test/client-source.mjs`：前端源码守卫（58 项，零依赖离线）：无硬编码颜色、主题 token、zh/en 字典键一致、所有静态文案 key 存在、注册元数据、「下载方式 → 画质」权重顺序、模式能力渐进出现、无遗留旧入口代码、已下载卡片内联保存路径与系统文件夹选择器调用、分享文案链接提取、画质分组/高级帧率和编码选择、关键 bug 修复点与 ARIA/窄屏断点等。
- `node test/douyin-quality.mjs`：抖音画质 URL/标签构造与档位 ID 防撞、文件名后缀离线测试（13 项）。
- `node test/quality.mjs`：通用画质模型 / yt-dlp 全变体展开 / 精确 pick.videoId / preset 上限 / 竖屏短边分辨率 / ffprobe 帧率解析 / 小红书多编码与原画候选离线测试（39 项）。
- `node test/engine-selection.mjs`：本地 HTTP server 模拟远端流的原生下载引擎集成测试（13 项）：videoId-only 选流、抖音/小红书多变体文件名不覆盖、无效 ID 失败关闭。
- `node test/privacy.mjs`：隐私审计自测（4 项）——个人路径/邮箱/凭据/本机私有标识命中、敏感值不回显、`__pycache__`/cookie 文件/截图等违禁文件检测。
- `node test/regression.mjs`：离线回归（使用临时 `DSH_HOME`、临时 `TEMP/TMP`、临时 `VLENS_WORK_DIR` 与临时下载目录，不联网、不碰真实数据）：设置校验、Cookie `#HttpOnly_`/注销清理、`/jobs` 排序与取消、全失败汇总、会话隔离、TTL 清理（含 `workTtlHours=0`）、流式落盘旧成品保护、xhs/douyin 重下失败不删旧文件、`/image` 边界、`/history`、`/open` 拒绝越界/不存在路径、工具 schema 等 100+ 项断言。
- `node scripts/selfcheck.mjs --tests`：结构自检 **42 项**（含隐私守卫：发布文本无本机路径/邮箱/凭据、插件目录无 cookies/config/profile 等运行态文件、vendor 无 `__pycache__`/`*.pyc`）并依次运行全部离线测试。
- `node scripts/privacy-audit.mjs <dir> --markers <本机私有标识清单>`：发布前深度隐私审计（可在解包后的 tgz/zip 和源码目录上运行）；不把私有标识写入仓库。
- `harness.mjs` / `api-harness.mjs` 会设置 `VLENS_NO_AUTOPRUNE=1`，避免带真实 `DSH_HOME` 做长冒烟时触发启动清理；测试可分别用 `VLENS_WORK_DIR` 隔离工作目录。

---

## 更新日志

首个正式公开版本 **1.0.0**（2026-12-17）：完整功能、修复、隐私加固与真实验证记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 致谢（MIT 开源来源）

- 原生引擎（B站 / 抖音 / 小红书 / 二维码）移植自 [dsh-media-downloader](https://github.com/lohana20061023-29/dsh-media-downloader)（MIT）
- 浏览器采集模块移植自 [dsh-media-grabber](https://www.npmjs.com/package/dsh-media-grabber)（MIT）
- yt-dlp 封装思路与 vendored yt-dlp 来自 [dsh-yt-downloader](https://github.com/stallenlu/dsh-yt-downloader)（MIT）

## AI 生成声明

本插件的界面改版、部分文档与测试在上述迭代中由 AI 辅助生成，并经过真实页面验证与人工审阅。核心后端引擎与 vendored 依赖来自下方致谢的 MIT 开源项目；使用者仍应对照自身环境验证第三方平台可用性与许可条款。

## 许可

MIT
