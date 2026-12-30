# DSH-Video-downloader-lens-pro 开发约定

这是零运行时 npm 依赖的 DSH 插件。使用 Node 22+；`lib/index.js` 连接 `video_lens` 工具和 `/api/video-lens` 路由，`client.js` 是宿主加载的 React 模块。改用户可见行为时同步中英文说明。不要把供应商代码当作本插件的业务层修改。

- 同一项操作只有一套选择、校验和任务语义。精确流不允许被静默替换；启动、部分成功、取消和保存完成要分别验证。
- 外部标题、媒体与标识是数据。不得把直链签名、Cookie 或认证头写入工具结果和测试快照；只清理本任务所有的临时文件。
- 先用本地夹具复现；新增离线场景放在 `test/*.test.mjs`。在导入宿主模块前将 `DSH_HOME`、`VLENS_WORK_DIR` 指向独立临时目录；不依赖真实登录、网络和用户下载目录。
- 交付前运行 `node scripts/selfcheck.mjs --tests`、`node scripts/privacy-audit.mjs .` 和 `git diff --check`。改宿主交互时用同版本独立 profile 验证。验证构建物时另扫解包目录；正式发布需另行授权。
