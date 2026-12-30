# DSH-Video-downloader-lens-pro

**在侧边栏下载视频，在对话里让 AI 回看细节。**

想保存一整节课，还是只想看清老师点了哪个按钮？这两件事可以分开做。侧边栏负责把选中的素材保存到本机；对话里的 AI 可以按时间、镜头和区域回查原片，不必先永久下载。

[English](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/README.en.md) · [完整使用手册](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.md) · [正式版下载](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/latest)

## 保存你需要的素材

打开 DSH 侧边栏 **「视频下载」** → 粘贴链接或整段分享文案 → **「解析链接」** → 预览并选择素材 → **「开始下载」**。

- **视频**：按来源选择画质、帧率和编码。选定的版本失效时会提示重选，不会悄悄换档。
- **图片和音频**：勾选图集中的几张原图、单独保存封面，或把有可用音轨的课程转成 MP3。
- **下载管理**：在「下载队列」查看进度，在「已下载」定位文件。文件丢失后，有来源记录的项目可以尝试重新获取；若原作品下架或变更，不保证能恢复原版。

| 来源 | 可以做什么 |
|---|---|
| B站 | 选画质和音轨，保存视频、封面或 MP3 |
| 抖音、小红书 | 保存视频、图集和封面，按作品选择素材 |
| YouTube 等 | 通过 yt-dlp 解析，覆盖 1000+ 站点，具体支持随站点变化 |

画质和可选素材取决于作品、账号权限与平台限制。支持下载的链接不一定支持 AI 观察。

## 让 AI 回到关键一帧

在对话里上传视频，或发送支持的 B站、抖音、小红书作品链接，直接说出问题。经授权后，插件在本机连续分析全片，帮 AI 定位镜头、动作和短暂变化，再按需回查同一版原件。

**学软件操作**

```text
看 02:10 到 02:40。他在哪个菜单改了导出参数？放大那一帧，再对比修改前后的数值。
```

**查录屏闪烁**

```text
点击保存后，右上角有没有一闪而过的报错？请对比变化前后的连续画面，标出时间。
```

还可以对照字幕、声音强弱与画面变化，或比较图集不同位置的细节。程序扫描全片不代表模型看过每一帧；音频测量和转写也不等于模型听到了原声。

## 安装

在 DSH 插件管理器中查找 `dsh-media-video-downloader-pro`（原「视频下载器pro」）。升级沿用原安装标识，面板需 DSH 所有者登录。

**切换安装来源后请重启 DSH。** 从本地 `link:` / `file:` 目录切到线上包（或反向切换）后，仅刷新页面或等待热重载不能保证运行中的宿主改用了新路径。重启后除了核对来源、名称、版本和面板，还要确认**当前进程实际解析到新安装路径**，再清理旧目录；否则可能仍引用旧路径，造成侧栏入口消失或详情页找不到 `client.js` / `locale`。同来源升级也请在重启后复查。

- **基础环境**：DSH ≥ 0.3.0-rc.2、Node.js ≥ 22。使用内置 yt-dlp 需要 Python 3.11+。
- **按需准备**：视频观察需要 FFmpeg 和 ffprobe，看图需要视觉模型。合并音视频、转换 MP3 需要 FFmpeg。

## 隐私与授权

只处理有权使用的内容。下载和观察分别授权，观察原件临时访问最长 24 小时。获准交付的画面、文字和附件路径可能发送给当前模型服务并保留在对话中；释放原件不会撤回已发送的内容。

首次刷新「已下载」会为下载目录及下两层的可识别媒体建立本地记录，包括其他程序存入的文件。删除文件和删除记录是两个选项，请在确认前核对。

## 测试与技术参考

[完整手册：平台登录、文件恢复、工具参数与接口](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.md) · [开发测试](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/docs/README.md#测试)

## 更新日志

[2.3.1](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.3.1) 修复 B 站新 CDN 兼容、观察失败诊断与音轨选项边界，并更新安装切换说明。[2.3.0](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/releases/tag/v2.3.0) 新增全片连续分析、同版回查和下载来源恢复。[全部更新](https://github.com/xin96536129-art/dsh-media-video-downloader-pro/blob/main/CHANGELOG.md)

MIT 许可。感谢 [dsh-media-downloader](https://github.com/lohana20061023-29/dsh-media-downloader)、[dsh-media-grabber](https://www.npmjs.com/package/dsh-media-grabber) 和 [dsh-yt-downloader](https://github.com/stallenlu/dsh-yt-downloader)。界面、代码、文档与测试有 AI 辅助参与。
