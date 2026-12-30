/**
 * dsh-media-video-downloader-pro —— 浏览器半侧（手写 __ModuleLoader__ bundle，无构建步骤）
 *
 * 面板负责下载和用户授权，理解由会话里的 video_observe 工具负责。
 * UI：「砂岩庭院」——待机时聚焦链接，选片时收起画幅；以面板实际宽度排版。
 * 同一份选流结果驱动预览、摘要和提交。控件服从宿主主题；插画随包离线提供。
 *
 * 两条硬规矩：工厂自带 module.exports；任何异常都吞掉，不能拖垮启动。
 */

window.__ModuleLoader__.load({
  id: 'dsh-media-video-downloader-pro',
  factory: function (require) {
    var module = { exports: {} }

    var React = null
    try { React = require('react') } catch (error) { React = null }

    var h = React ? React.createElement : null
    var useState = React ? React.useState : null
    var useEffect = React ? React.useEffect : null
    var useRef = React ? React.useRef : null

    var NS = 'dsh-media-video-downloader-pro'
    var API = '/api/video-lens'

    if (!React || !h) {
      module.exports = { name: NS, inject: ['slots', 'locale'], apply: function () { } }
      return module.exports
    }

    // =====================================================================
    // 文案：优先 ctx.locale（register + bind），找不到时回落到内置中文
    // =====================================================================

    var T = {
      title: '视频下载',
      productName: 'DSH-Video-downloader-lens-pro',
      mediaTypes: '视频 · 图集 · 音频',
      subtitle: '哔哩哔哩、抖音、小红书、YouTube 等',
      preview: '预览封面', closePreview: '关闭预览',
      findFile: '按文件名或格式筛选', clearFilter: '清空筛选', noResults: '没有匹配的文件',
      activity: '下载记录', jumpQueue: '查看队列',
      streamSize: '视频流约 {size}，不含额外音轨或附件',
      noAudio: '该画质没有声音', splitTracks: '未找到 FFmpeg，将分别保存视频和音轨。',
      needMux: '这个画质需要 FFmpeg 合并音轨。请选择其他画质，或在设置中检查引擎。',
      needMp3: '转 MP3 需要 FFmpeg。请先在设置中检查引擎。',
      tracks: '音画合并', folderShared: '保存目录由所有会话共享',
      received: '已接收 {size}',
      settings: '设置',
      clearUrl: '清空链接',
      backToDownload: '返回下载',
      retry: '重试',
      refresh: '刷新',
      loading: '加载中…',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      apply: '应用',
      applying: '应用中…',
      saveFailed: '保存失败',
      stepParse: '解析链接',
      stepPick: '选择素材',
      stepPickAudio: '选择音频与素材',
      stepPickExtras: '选择附加素材',
      stepPickImages: '选择图文图片',
      urlLabel: '视频 / 图文链接',
      urlPlaceholder: '粘贴链接或分享文案',
      urlHint: '按回车解析。支持粘贴整段分享文案，不会自动下载。',
      parse: '解析链接',
      parsing: '解析中…',
      needUrl: '先粘一条链接',
      noUrlInText: '没有找到链接：请粘贴包含 http(s) 链接的分享文案，或只粘贴链接本身。',
      parseFailed: '解析失败',
      parsingTitle: '正在识别标题与素材…',
      parsingHint: '可能需要几秒；不同站点速度不同。',
      showDetails: '查看详细错误',
      sourceBilibili: '哔哩哔哩',
      sourceDouyin: '抖音',
      sourceXhs: '小红书',
      sourceYtdlp: 'yt-dlp',
      sourceBrowser: '网页',
      sourceUnknown: '其他来源',
      kindVideo: '视频作品',
      kindImages: '图文作品',
      kindAudio: '纯音频',
      noVideo: '这条链接没有视频（图文作品）',
      untitled: '未命名',
      coverAlt: '作品封面',
      imageAlt: '第 {n} 张图片',
      avatarAlt: '作者头像',
      selectedVideo: '视频',
      videoLabel: '视频',
      selectedAudio: '仅音频 MP3',
      selectedExtraAudio: '另存音轨',
      selectedExtraMp3: '另存音轨 MP3',
      selectedCover: '封面',
      selectedImages: '{n} 张图片',
      selectedAvatar: '头像',
      selectedPrefix: '已选',
      nothingSelected: '还未选择任何素材',
      selectAtLeast: '至少选择一项要下载的内容',
      modeAudio: '仅音频（MP3）',
      modeNone: '仅图片',
      modeNoneHint: '已跳过视频；可在下方勾选封面、图文图片或头像。',
      modeAudioHint: '只转换音轨，不保存视频。',
      pureAudioHint: '这是纯音频来源，将下载为 MP3。',
      quality: '视频画质',
      qualityCount: '{n} 档',
      recommended: '推荐',
      vip: '会员',
      advancedOptions: '高级选项',
      advancedOptionsHint: '帧率 / 编码（默认自动）',
      fpsLabel: '帧率',
      codecLabel: '编码',
      autoRecommended: '自动（推荐）',
      fpsUnavailable: '平台未提供帧率信息',
      codecUnavailable: '平台未提供编码信息',
      moreQualities: '更多画质（{n}）',
      lessQualities: '收起画质',
      audioTrack: '音轨',
      audioTrackHintVideo: '随视频合并',
      audioTrackHintAudio: '转为 MP3',
      extraAudio: '另存一份音轨',
      toMp3: '转 MP3',
      images: '图文图片',
      imagesSelected: '已选 {n} / {total}',
      selectAll: '全选',
      clearAll: '清空',
      showAllImages: '展开全部 {n} 张',
      collapseImages: '收起图片',
      selectImage: '选择第 {n} 张图片',
      attachments: '附加素材',
      covers: '封面',
      avatar: '作者头像',
      downloadMode: '下载方式',
      modeVideo: '视频',
      download: '开始下载',
      submitting: '正在提交…',
      submitted: '已加入下载队列',
      submitFailed: '提交失败',
      downloadQueue: '下载队列',
      queueEmptyTitle: '队列为空',
      queueEmptyDesc: '解析后可以先选画质和素材，再开始下载。',
      queueLoadFailed: '下载队列加载失败',
      queueRunningCount: '{n} 进行中',
      jobRunning: '下载中',
      jobDone: '完成',
      jobDonePartial: '部分完成',
      jobError: '失败',
      jobCanceled: '已取消',
      cancel: '取消',
      canceling: '正在取消…',
      cancelFailed: '取消失败：任务可能已结束',
      retryJob: '重试',
      retrying: '正在重试…',
      retried: '已重试，新任务已加入队列',
      retryFailed: '重新提交失败',
      itemsProgress: '{done} / {total} 项',
      itemsFailed: '{n} 项失败',
      showItems: '查看 {n} 项明细',
      hideItems: '收起明细',
      progressLabel: '{title} 的进度',
      itemWorking: '进行中',
      itemMerging: '合并中…',
      itemError: '失败',
      history: '已下载',
      historyCount: '已加载 {n} 项',
      showMoreHistory: '显示更多（剩余 {n}）',
      historyEmptyTitle: '还没有下载文件',
      historyEmptyDesc: '下载完成后会出现在这里。',
      historyLoadFailed: '已下载列表加载失败',
      olderEntries: '加载更早的记录',
      findOrigin: '来源推断',
      legacyName: '旧文件名或作品 ID（如 [19 位抖音 ID]）',
      makeCandidate: '生成候选',
      candidateHint: '根据记录推断·待核对',
      manualHint: '请输入旧文件名或作品 ID，生成候选链接。',
      savedOrigin: '已保存来源',
      probeCandidate: '确认解析并选档',
      missingFile: '文件缺失',
      copyOrigin: '复制链接',
      copiedOrigin: '已复制',
      copyManually: '请手动选择并复制上面的链接。',
      fillOrigin: '填入解析栏',
      recoverFile: '确认重新获取',
      recoverHint: '将从来源重新下载到当前下载目录，内容可能有变化。',
      linkFile: '重新关联',
      linkPath: '当前下载目录内的文件路径',
      checkFile: '校验并关联',
      linkedFile: '文件校验通过，已重新关联。',
      localDownloads: '本机下载', downloadRecords: '下载记录', noRecords: '暂无下载记录', restore: '恢复',
      retained: '查看旧版单独保留的来源', backToRecords: '返回下载记录', retainedHint: '这里只显示旧版删除下载记录时保留的来源，不会恢复已删除的记录。',
      titleSearch: '按标题搜索', titleKeywords: '输入标题或 #标签', useTitle: '用标题搜索',
      searchHint: '点击后在新窗口搜索，只提交输入的关键词。浏览器可能使用该站登录状态。核对后将作品链接复制到解析栏。',
      invalidKeywords: '请输入标题或 #标签，可保留常用标点。请勿填写路径、链接或登录信息。',
      searchDouyin: '在抖音搜索', searchBili: '在 B 站搜索',
      removeMenu: '删除', removeTitle: '选择要删除的内容', confirmRemove: '确认删除',
      removeRecords: '删除下载记录和来源记录', removeFile: '删除本机文件',
      recordsImpact: '清除下载历史及已保存的来源，无法撤销。', fileImpact: '将文件移到回收站。',
      recordsRemoved: '下载记录和来源记录已删除', fileRemoved: '文件已移到回收站', bothRemoved: '文件已移到回收站，相关记录已删除',
      noRecord: '没有对应的下载记录', invalidRow: '记录不可用，请刷新列表。', unsafeRow: '无法安全核实此项，已禁用删除。',
      checkRemoval: '请关闭弹窗，核对刷新后的文件和记录。',
      recoveryError: '操作失败，请重试。',
      today: '今天',
      yesterday: '昨天',
      earlier: '更早',
      justNow: '刚刚',
      minutesAgo: '{n} 分钟前',
      hoursAgo: '{n} 小时前',
      open: '定位文件',
      opening: '打开中…',
      openFailed: '打开失败',
      settingsTitle: '设置',
      settingsDesc: '每项设置单独保存，保存后立即生效。',
      reviewTitle: '自动理解与暂存',
      reviewHint: '在 DSH 会话权限中切换自动审查（Auto），无需在插件里另行开启。DSH 逐次审查，插件不重复询问。原件与索引在本机暂存最长 24 小时，所选内容可能发送给当前模型并保留在历史中。',
      secretWindows: '代理凭据和登录 Cookie 由 Windows DPAPI 加密保存在本机。',
      secretSession: '代理凭据和登录 Cookie 仅保存在内存中，重启宿主后需重新输入。',
      secretNone: '插件尚未保存代理凭据或登录 Cookie。',
      secretLegacy: '旧版凭据仍以明文保存。下次成功保存设置时将迁移，也可以直接清除凭据。',
      forgetLogin: '清除已保存的登录',
      sectionSaveNetwork: '保存与网络',
      saveDir: '保存目录',
      saveDirHint: '绝对路径；下载完成后「已下载」会扫描这个目录。',
      saveDirPlaceholder: '输入保存目录的绝对路径',
      saveDirRequired: '保存目录不能为空',
      saveDirNotSet: '尚未设置保存路径',
      changeSaveDir: '更改',
      changeSaveDirLabel: '更改保存路径',
      pickingFolder: '正在选择…',
      pickerUnavailable: '无法打开系统文件夹选择器，请手动输入路径',
      proxy: '代理',
      proxyHint: '留空不更改，替换时请输入完整地址。清除会移除凭据并恢复系统代理。仅影响 yt-dlp 和部分下载。',
      proxyNone: '未配置代理',
      proxyProtected: '代理凭据已隐藏',
      clearProxy: '清除代理',
      proxyFailed: '代理保存失败，请检查地址和协议（HTTP、HTTPS 或 SOCKS）。',
      proxyOnline: '在线',
      proxyOffline: '未监听',
      proxySystem: '系统代理',
      statusLoading: '读取中…',
      sectionCookies: 'Cookie 与登录',
      cookieSourceHint: '切换 Cookie 来源会替换已导入的 Cookie，并清除插件保存的 B 站登录。',
      cookieFile: '外部 Cookie 文件路径',
      cookieFileHint: '只读 Netscape 文件，不在插件目录保留副本。清空路径后保存即可断开。',
      cookieFilePlaceholder: 'C:/Users/you/cookies.txt',
      importedCookies: '正在使用已导入的 Netscape Cookie（内容隐藏）',
      clearImported: '清空所有已导入的 Cookie',
      browserCookie: '从浏览器读取 Cookie',
      browserCookieHint: '仅用于 yt-dlp。浏览器与文件来源只能选一种。',
      browserNone: '不使用',
      sectionLogin: 'B 站账号',
      loggedIn: '已登录：{name}',
      loggedOut: '未登录（匿名最高 480P）',
      loginLoading: '读取登录状态…',
      loginFailed: '登录失败',
      qrStart: '扫码登录',
      qrRegenerate: '重新生成',
      qrHint: '用 B 站 App 扫码',
      qrWaiting: '等待扫码…',
      qrScanned: '已扫码，请在手机上确认',
      qrSwitch: '验证 Cookie 会停止本次扫码。',
      qrExpired: '二维码已过期',
      qrOk: '登录成功',
      qrStarting: '生成二维码…',
      qrFailed: '二维码生成失败',
      qrAlt: 'B 站登录二维码',
      pasteCookie: '或粘贴 Cookie（SESSDATA=…）',
      pasteCookiePlaceholder: 'SESSDATA=…',
      saveCookie: '保存 Cookie',
      cookieSaving: '校验中…',
      cookieInvalid: 'Cookie 无效或已过期',
      cookieEmpty: '请先粘贴 Cookie',
      logout: '退出登录',
      logoutHint: '退出会断开外部文件或浏览器，不修改原件。对已导入的 Cookie，只移除 B 站条目。',
      loggingOut: '退出中…',
      loginSuccess: '登录成功',
      sectionEngine: '引擎状态',
      ytdlp: 'yt-dlp',
      ffmpeg: 'ffmpeg',
      ready: '就绪',
      notReady: '不可用',
      engineNote: '抖音 / 小红书无需登录（原生解析）；B 站高清需要登录。',
      stateLoadFailed: '状态加载失败',
      loginRequired: 'DSH 登录已失效，请重新登录后刷新面板。',
      ownerRequired: 'DSH 拒绝了这次请求（403）。请从所有者会话重新打开面板；若仍失败，请重新登录 DSH。',
      settingsLoadFailed: '设置加载失败',
    }

    var T_EN = {
      title: 'Video Download',
      productName: 'DSH-Video-downloader-lens-pro',
      mediaTypes: 'Video · Images · Audio',
      subtitle: 'Bilibili, Douyin, Xiaohongshu, YouTube and more',
      preview: 'Preview cover', closePreview: 'Close preview',
      findFile: 'Filter by name or format', clearFilter: 'Clear filter', noResults: 'No matching files',
      activity: 'Transfers', jumpQueue: 'View queue',
      streamSize: 'Video stream: about {size}, excluding extra audio or artwork',
      noAudio: 'This quality has no sound', splitTracks: 'FFmpeg not found. Video and audio will be saved separately.',
      needMux: 'This quality needs FFmpeg to merge audio. Choose another quality or check the engine in Settings.',
      needMp3: 'MP3 conversion needs FFmpeg. Check the engine in Settings.',
      tracks: 'Muxed audio', folderShared: 'Shared across all sessions',
      received: 'Received {size}',
      settings: 'Settings',
      clearUrl: 'Clear link',
      backToDownload: 'Back to download',
      retry: 'Retry',
      refresh: 'Refresh',
      loading: 'Loading…',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      apply: 'Apply',
      applying: 'Applying…',
      saveFailed: 'Save failed',
      stepParse: 'Parse link',
      stepPick: 'Choose assets',
      stepPickAudio: 'Audio & extras',
      stepPickExtras: 'Choose extras',
      stepPickImages: 'Choose images',
      urlLabel: 'Video / image-post link',
      urlPlaceholder: 'Paste a link or share text',
      urlHint: 'Press Enter to inspect the link. Nothing downloads automatically.',
      parse: 'Inspect',
      parsing: 'Parsing…',
      needUrl: 'Paste a link first',
      noUrlInText: 'No link found. Paste a share message containing an http(s) link, or paste the link itself.',
      parseFailed: 'Could not parse',
      parsingTitle: 'Reading title and assets…',
      parsingHint: 'This can take a few seconds; some sites are slower.',
      showDetails: 'Show error details',
      sourceBilibili: 'Bilibili',
      sourceDouyin: 'Douyin',
      sourceXhs: 'Xiaohongshu',
      sourceYtdlp: 'yt-dlp',
      sourceBrowser: 'Web page',
      sourceUnknown: 'Other source',
      kindVideo: 'Video',
      kindImages: 'Image post',
      kindAudio: 'Audio only',
      noVideo: 'This link has no video (image post)',
      untitled: 'Untitled',
      coverAlt: 'Cover image',
      imageAlt: 'Image {n}',
      avatarAlt: 'Author avatar',
      selectedVideo: 'Video',
      videoLabel: 'Video',
      selectedAudio: 'Audio MP3',
      selectedExtraAudio: 'extra audio',
      selectedExtraMp3: 'extra MP3',
      selectedCover: 'cover',
      selectedImages: '{n} images',
      selectedAvatar: 'avatar',
      selectedPrefix: 'Selected',
      nothingSelected: 'Nothing selected yet',
      selectAtLeast: 'Select at least one item to download',
      modeAudio: 'Audio only (MP3)',
      modeNone: 'Images only',
      modeNoneHint: 'Video skipped. Pick a cover, images or avatar below.',
      modeAudioHint: 'Convert the audio without saving video.',
      pureAudioHint: 'This is an audio-only source; it will be saved as MP3.',
      quality: 'Video quality',
      qualityCount: '{n} options',
      recommended: 'Recommended',
      vip: 'VIP',
      advancedOptions: 'Advanced options',
      advancedOptionsHint: 'Frame rate / codec (Auto by default)',
      fpsLabel: 'Frame rate',
      codecLabel: 'Codec',
      autoRecommended: 'Auto (recommended)',
      fpsUnavailable: 'The platform provides no frame-rate metadata',
      codecUnavailable: 'The platform provides no codec metadata',
      moreQualities: 'More qualities ({n})',
      lessQualities: 'Show fewer',
      audioTrack: 'Audio track',
      audioTrackHintVideo: 'Mux with video',
      audioTrackHintAudio: 'Convert to MP3',
      extraAudio: 'Also save a separate audio track',
      toMp3: 'Convert to MP3',
      images: 'Image post',
      imagesSelected: '{n} of {total} selected',
      selectAll: 'Select all',
      clearAll: 'Clear',
      showAllImages: 'Show all {n} images',
      collapseImages: 'Show fewer',
      selectImage: 'Select image {n}',
      attachments: 'Extras',
      covers: 'Cover',
      avatar: 'Author avatar',
      downloadMode: 'Download as',
      modeVideo: 'Video',
      download: 'Start download',
      submitting: 'Submitting…',
      submitted: 'Added to download queue',
      submitFailed: 'Could not start download',
      downloadQueue: 'Download queue',
      queueEmptyTitle: 'Your queue is empty',
      queueEmptyDesc: 'Check quality and extras before starting a download.',
      queueLoadFailed: 'Could not load the download queue',
      queueRunningCount: '{n} running',
      jobRunning: 'Downloading',
      jobDone: 'Done',
      jobDonePartial: 'Partially done',
      jobError: 'Failed',
      jobCanceled: 'Canceled',
      cancel: 'Cancel',
      canceling: 'Canceling…',
      cancelFailed: 'Could not cancel: the task may have finished',
      retryJob: 'Retry',
      retrying: 'Retrying…',
      retried: 'Retried. The new download is in the queue.',
      retryFailed: 'Could not submit again',
      itemsProgress: '{done} / {total} items',
      itemsFailed: '{n} failed',
      showItems: 'Show {n} items',
      hideItems: 'Hide items',
      progressLabel: 'Progress for {title}',
      itemWorking: 'Working',
      itemMerging: 'Muxing…',
      itemError: 'Failed',
      history: 'Downloads',
      historyCount: '{n} entries loaded',
      showMoreHistory: 'Show more ({n} left)',
      historyEmptyTitle: 'No downloaded files yet',
      historyEmptyDesc: 'Finished downloads will appear here.',
      historyLoadFailed: 'Could not load downloads',
      olderEntries: 'Load older entries',
      findOrigin: 'Infer source',
      legacyName: 'Old filename or post ID (e.g. [19-digit Douyin ID])',
      makeCandidate: 'Suggest link',
      candidateHint: 'Inferred from record · Verify before use',
      manualHint: 'Enter an old filename or post ID to suggest a link.',
      savedOrigin: 'Saved source',
      probeCandidate: 'Confirm and check formats',
      missingFile: 'File missing',
      copyOrigin: 'Copy link',
      copiedOrigin: 'Copied',
      copyManually: 'Select and copy the link above manually.',
      fillOrigin: 'Use in parser',
      recoverFile: 'Confirm re-download',
      recoverHint: 'Downloads to the current download folder. The source may have changed.',
      linkFile: 'Relink',
      linkPath: 'File path within the current download folder',
      checkFile: 'Verify and relink',
      linkedFile: 'File verified and relinked.',
      localDownloads: 'Local downloads', downloadRecords: 'Download records', noRecords: 'No download records yet', restore: 'Restore',
      retained: 'View sources retained in older versions', backToRecords: 'Back to download records', retainedHint: 'Only previously retained sources are shown. Removed download records stay removed.',
      titleSearch: 'Search by title', titleKeywords: 'Enter title or #hashtags', useTitle: 'Search using title',
      searchHint: 'Click to search in a new window with just these keywords. Your browser may use an existing sign-in. Verify the result and paste its link into the parser.',
      invalidKeywords: 'Use title text, #hashtags and common punctuation. Do not enter paths, links or credentials.',
      searchDouyin: 'Search Douyin', searchBili: 'Search Bilibili',
      removeMenu: 'Delete', removeTitle: 'Choose what to delete', confirmRemove: 'Confirm deletion',
      removeRecords: 'Delete download and source records', removeFile: 'Delete local file',
      recordsImpact: 'Permanently remove the download history and saved source.', fileImpact: 'Move the file to the Recycle Bin.',
      recordsRemoved: 'Download and source records deleted', fileRemoved: 'File moved to the Recycle Bin', bothRemoved: 'File moved to the Recycle Bin and records deleted',
      noRecord: 'No associated download record', invalidRow: 'Record unavailable. Refresh the list.', unsafeRow: 'Cannot verify this item safely. Deletion disabled.',
      checkRemoval: 'Close this dialog and check the refreshed files and records.',
      recoveryError: 'Action failed. Try again.',
      today: 'Today',
      yesterday: 'Yesterday',
      earlier: 'Earlier',
      justNow: 'Just now',
      minutesAgo: '{n} min ago',
      hoursAgo: '{n} h ago',
      open: 'Show in folder',
      opening: 'Opening…',
      openFailed: 'Could not open',
      settingsTitle: 'Settings',
      settingsDesc: 'Save each setting separately. Changes take effect immediately.',
      reviewTitle: 'Automatic analysis and storage',
      reviewHint: 'Select Auto in DSH session permissions. DSH reviews each call without a second plugin prompt. Originals and indexes stay on disk for up to 24 hours. Selected evidence may be sent to the current model and retained in chat history.',
      secretWindows: 'Windows DPAPI encrypts proxy credentials and sign-in cookies stored on this device.',
      secretSession: 'Proxy credentials and sign-in cookies stay in memory only. Enter them again after the host restarts.',
      secretNone: 'The plugin has no saved proxy credentials or sign-in cookies.',
      secretLegacy: 'Older credentials are still stored in plaintext. Save settings to migrate them, or clear the credentials.',
      forgetLogin: 'Clear saved sign-in',
      sectionSaveNetwork: 'Saving & network',
      saveDir: 'Save folder',
      saveDirHint: 'Absolute path. The Downloads list scans this folder.',
      saveDirPlaceholder: 'Absolute folder path',
      saveDirRequired: 'Save folder cannot be empty',
      saveDirNotSet: 'No save folder yet',
      changeSaveDir: 'Change',
      changeSaveDirLabel: 'Change folder',
      pickingFolder: 'Opening…',
      pickerUnavailable: 'Could not open the folder picker. Enter the path manually.',
      proxy: 'Proxy',
      proxyHint: 'Leave blank to keep the proxy or enter a full URL to replace it. Clearing removes credentials and restores the system proxy. Affects yt-dlp and some downloads only.',
      proxyNone: 'No proxy configured',
      proxyProtected: 'Proxy credentials hidden',
      clearProxy: 'Clear proxy',
      proxyFailed: 'Could not save the proxy. Check the URL and protocol (HTTP, HTTPS or SOCKS).',
      proxyOnline: 'Online',
      proxyOffline: 'Not reachable',
      proxySystem: 'System proxy',
      statusLoading: 'Loading…',
      sectionCookies: 'Cookies & sign-in',
      cookieSourceHint: 'Switching cookie sources replaces imported cookies and clears the Bilibili sign-in saved by the plugin.',
      cookieFile: 'External cookie file path',
      cookieFileHint: 'Netscape files are read-only. The plugin keeps no copy in its folder. Clear the path and save to disconnect.',
      cookieFilePlaceholder: 'C:/Users/you/cookies.txt',
      importedCookies: 'Using imported Netscape cookies (contents hidden)',
      clearImported: 'Clear all imported cookies',
      browserCookie: 'Read cookies from browser',
      browserCookieHint: 'For yt-dlp only. Choose either a browser or a file.',
      browserNone: 'Do not use',
      sectionLogin: 'Bilibili account',
      loggedIn: 'Signed in: {name}',
      loggedOut: 'Not signed in (480P max anonymously)',
      loginLoading: 'Reading sign-in status…',
      loginFailed: 'Sign-in failed',
      qrStart: 'Sign in with QR',
      qrRegenerate: 'Generate again',
      qrHint: 'Scan with the Bilibili app',
      qrWaiting: 'Waiting for scan…',
      qrScanned: 'Scanned — confirm on your phone',
      qrSwitch: 'Verifying a cookie will stop this QR sign-in.',
      qrExpired: 'QR code expired',
      qrOk: 'Signed in',
      qrStarting: 'Generating QR code…',
      qrFailed: 'Could not generate QR code',
      qrAlt: 'Bilibili sign-in QR code',
      pasteCookie: 'Or paste a Cookie (SESSDATA=…)',
      pasteCookiePlaceholder: 'SESSDATA=…',
      saveCookie: 'Save Cookie',
      cookieSaving: 'Checking…',
      cookieInvalid: 'Cookie is invalid or expired',
      cookieEmpty: 'Paste a Cookie first',
      logout: 'Sign out',
      logoutHint: 'Signing out disconnects the external file or browser without changing it. Only Bilibili entries are removed from imported cookies.',
      loggingOut: 'Signing out…',
      loginSuccess: 'Signed in',
      sectionEngine: 'Engines',
      ytdlp: 'yt-dlp',
      ffmpeg: 'ffmpeg',
      ready: 'Ready',
      notReady: 'Unavailable',
      engineNote: 'Douyin / Xiaohongshu need no login (native). Bilibili HD needs sign-in.',
      stateLoadFailed: 'Could not load status',
      loginRequired: 'Sign in to DSH again, then reload this panel.',
      ownerRequired: 'DSH denied this request (403). Reopen the panel as the owner. If it still fails, sign in to DSH again.',
      settingsLoadFailed: 'Could not load settings',
    }

    var DICTS = { zh: T, en: T_EN }
    var boundT = null

    function bindLocale(ctx) {
      try {
        if (!ctx || !ctx.locale) return
        if (typeof ctx.locale.register === 'function') {
          var dispose = ctx.locale.register(NS, DICTS)
          if (typeof ctx.effect === 'function') {
            try {
              ctx.effect(function () { return typeof dispose === 'function' ? dispose : function () { } }, 'dsh-media-video-downloader-pro: locale')
            } catch (e) { /* ignore */ }
          }
        }
        if (typeof ctx.locale.bind === 'function') boundT = ctx.locale.bind(NS)
      } catch (e) { boundT = null }
    }

    function t(key, vars) {
      var s = null
      if (boundT) {
        try {
          var v = boundT(key, vars)
          if (typeof v === 'string' && v && v !== key) s = v
        } catch (e) { /* ignore */ }
      }
      if (s == null) s = T[key]
      if (typeof s !== 'string') return key
      if (vars) {
        for (var k in vars) {
          if (Object.prototype.hasOwnProperty.call(vars, k)) s = s.split('{' + k + '}').join(String(vars[k]))
        }
      }
      return s
    }

    // =====================================================================
    // 图标（自绘 inline SVG，统一 1.75 描边 / currentColor；不引图标包）
    // =====================================================================

    var ICON_PATHS = {
      iris: ['M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0','M14.3 8H2.83M16.6 12l-5.73-9.94M14.3 16l5.73-9.94M9.7 16h11.47M7.4 12l5.73 9.94M9.7 8 3.97 17.94'],
      expand: ['M4 10V4h6M14 4h6v6M20 14v6h-6M10 20H4v-6'],
      queue: ['M3 5h18M3 12h9M3 19h6M18 10v10m-4-4 4 4 4-4'],
      search: ['M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0','m16 16 5 5'],
      arrow: ['M4 12h16m-7-7 7 7-7 7'],
      link: ['M10 13a5 5 0 0 0 7.07 0l2-2a5 5 0 0 0-7.07-7.07l-1 1', 'M14 11a5 5 0 0 0-7.07 0l-2 2a5 5 0 0 0 7.07 7.07l1-1'],
      download: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
      video: ['M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M10 9l5 3-5 3z'],
      music: ['M9 18V5l12-2v13', 'M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3z', 'M21 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3z'],
      image: ['M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M7 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M21 15l-5-5L5 21'],
      user: ['M20 21a8 8 0 0 0-16 0', 'M12 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
      folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
      sliders: ['M4 6h9', 'M17 6h3', 'M15 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4z', 'M4 12h3', 'M11 12h9', 'M9 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z', 'M4 18h9', 'M17 18h3', 'M15 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4z'],
      refresh: ['M20 12a8 8 0 1 1-2.3-5.6', 'M20 4v5h-5'],
      x: ['M6 6l12 12', 'M18 6L6 18'],
      check: ['M5 12l4.5 4.5L19 7'],
      alert: ['M12 3l10 18H2L12 3z', 'M12 9v5', 'M12 17.5v.5'],
      arrowLeft: ['M19 12H5', 'M11 18l-6-6 6-6'],
      chevronDown: ['M6 9l6 6 6-6'],
      chevronUp: ['M6 15l6-6 6 6'],
      info: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M12 11v5', 'M12 7.5v.5'],
      file: ['M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z', 'M14 3v6h6'],
    }

    function icon(name, size) {
      var d = ICON_PATHS[name] || ICON_PATHS.info
      var s = size || 16
      return h('svg', {
        className: 'vlens-ico', width: s, height: s, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      }, d.map(function (p, i) { return h('path', { key: i, d: p }) }))
    }

    // =====================================================================
    // 基础工具
    // =====================================================================

    function panelResponse(r) {
      // The Host can reject a request with no JSON body before our route is called.
      if (r.status === 401 || r.status === 403) return { ok: false, message: t(r.status === 401 ? 'loginRequired' : 'ownerRequired') }
      return r.json()
    }
    function post(route, body) {
      return fetch(API + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(panelResponse)
    }
    function getJson(route) { return fetch(API + route).then(panelResponse) }

    function fmtDur(sec) {
      var s = Math.max(0, Math.floor(Number(sec) || 0))
      if (s >= 3600) return String(Math.floor(s / 3600)) + ':' + String(Math.floor((s % 3600) / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
      return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
    }
    function fmtSize(b) {
      var v = Number(b) || 0
      if (v <= 0) return ''
      var u = ['B', 'KB', 'MB', 'GB'], i = 0
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1 }
      return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + u[i]
    }
    function imgUrl(u) { return API + '/image?url=' + encodeURIComponent(u) }
    function pad2(n) { return String(n).padStart(2, '0') }
    function textOrEmpty(v) { return v === null || v === undefined ? '' : String(v) }

    function sourceLabel(source) {
      if (source === 'bilibili') return t('sourceBilibili')
      if (source === 'douyin') return t('sourceDouyin')
      if (source === 'xhs') return t('sourceXhs')
      if (source === 'ytdlp') return t('sourceYtdlp')
      if (source === 'browser') return t('sourceBrowser')
      return source ? String(source) : t('sourceUnknown')
    }

    /**
     * 从整段分享文案里提取第一个链接（抖音/小红书等复制分享得到的文本常带标题、表情与口令）。
     * 支持带 scheme 的 http(s) 链接，以及常见站点缺省 scheme 的链接（自动补 https://）。
     */
    function extractUrl(text) {
      var raw = String(text || '').trim()
      if (!raw) return ''
      var found = ''
      var m = raw.match(/https?:\/\/[^\s<>"'\u0080-\uffff]+/i)
      if (m) found = m[0]
      if (!found) {
        var m2 = raw.match(/((?:[a-z0-9-]+\.)*(?:douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|xiaohongshu\.com|xhslink\.com|youtube\.com|youtu\.be|tiktok\.com)\/[^\s<>"'\u0080-\uffff]+)/i)
        if (m2) found = 'https://' + m2[1]
      }
      if (!found) return ''
      return found.replace(/[)\].,;!?]+$/g, '')
    }

    function dirOf(rel) {
      var p = String(rel || '').replace(/\\/g, '/')
      var i = p.lastIndexOf('/')
      return i > 0 ? p.slice(0, i) : ''
    }
    function extOf(name) { var m = /\.([a-z0-9]+)$/i.exec(String(name || '')); return m ? m[1].toLowerCase() : '' }
    function fileKind(name) {
      var e = extOf(name)
      if (['mp4', 'mkv', 'webm', 'mov', 'flv', 'ts', 'm4v'].indexOf(e) >= 0) return 'video'
      if (['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg', 'opus'].indexOf(e) >= 0) return 'audio'
      if (['jpg', 'jpeg', 'png', 'webp', 'gif'].indexOf(e) >= 0) return 'image'
      return 'file'
    }
    function dayGroup(iso) {
      var d = new Date(iso)
      if (isNaN(d.getTime())) return 'earlier'
      var now = new Date()
      var startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      if (d.getTime() >= startToday) return 'today'
      if (d.getTime() >= startToday - 86400000) return 'yesterday'
      return 'earlier'
    }
    function historyGroups(items) {
      var buckets = { today: [], yesterday: [], earlier: [] }
      for (var i = 0; i < items.length; i++) buckets[dayGroup(items[i].mtime)].push(items[i])
      var out = []
      if (buckets.today.length) out.push({ key: 'today', label: t('today'), items: buckets.today })
      if (buckets.yesterday.length) out.push({ key: 'yesterday', label: t('yesterday'), items: buckets.yesterday })
      if (buckets.earlier.length) out.push({ key: 'earlier', label: t('earlier'), items: buckets.earlier })
      return out
    }
    function fmtHistoryTime(iso) {
      var d = new Date(iso)
      if (isNaN(d.getTime())) return ''
      var now = new Date()
      var diff = now.getTime() - d.getTime()
      if (diff < 60000) return t('justNow')
      if (diff < 3600000) return t('minutesAgo', { n: Math.max(1, Math.round(diff / 60000)) })
      if (diff < 86400000) return t('hoursAgo', { n: Math.max(1, Math.round(diff / 3600000)) })
      var hhmm = pad2(d.getHours()) + ':' + pad2(d.getMinutes())
      var startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      if (d.getTime() >= startToday - 86400000) return t('yesterday') + ' ' + hhmm
      return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hhmm
    }

    /** 图片加载失败 → 占位（不展示 broken image）。 */
    function SafeImg(props) {
      var st = useState(false)
      var failed = st[0]
      var setFailed = st[1]
      if (failed) {
        return h('span', { className: props.fallbackClass || 'vlens-img-fallback', 'aria-hidden': 'true' }, icon('image', props.iconSize || 16))
      }
      return h('img', {
        src: props.src, alt: props.alt || '', className: props.className || 'vlens-img', loading: 'lazy',
        onError: function () { setFailed(true) },
      })
    }

    // =====================================================================
    // 选择 / 进度纯函数
    // =====================================================================

    /** 把候选流按 group 分成画质主卡；保持后端返回的顺序（首组=推荐）。 */
    function qualityGroups(videos) {
      var groups = []
      var byKey = Object.create(null)
      var list = videos || []
      for (var i = 0; i < list.length; i++) {
        var v = list[i] || {}
        var key = v.group !== undefined && v.group !== null && v.group !== ''
          ? String(v.group)
          : String(v.qn !== undefined ? v.qn : (v.height !== undefined ? v.height : i))
        var g = byKey[key]
        if (!g) {
          g = { key: key, label: v.groupLabel || v.label || t('videoLabel'), variants: [] }
          byKey[key] = g
          groups.push(g)
        }
        g.variants.push(v)
      }
      return groups
    }

    function visibleQualities(groups, selected, expanded) {
      if (expanded || groups.length <= 6) return groups
      var shown = groups.slice(0, 5)
      if (selected && shown.indexOf(selected) < 0) shown[4] = selected
      return shown
    }

    function fpsValues(variants) {
      var out = []
      var list = variants || []
      for (var i = 0; i < list.length; i++) {
        var f = Number(list[i].fps) || 0
        if (f > 0 && out.indexOf(f) < 0) out.push(f)
      }
      out.sort(function (a, b) { return b - a })
      return out
    }

    function codecValues(variants) {
      var out = []
      var list = variants || []
      for (var i = 0; i < list.length; i++) {
        var c = String(list[i].codec || '')
        if (c && out.indexOf(c) < 0) out.push(c)
      }
      return out
    }

    /** 在组内按帧率/编码偏好取候选；不匹配时自动回退到该组推荐项。 */
    function pickVariant(variants, fps, codec) {
      var list = variants || []
      var pool = list
      var wantFps = fps && fps !== 'auto' ? Number(fps) : 0
      var wantCodec = codec && codec !== 'auto' ? String(codec) : ''
      if (wantFps > 0) {
        var pf = []
        for (var i = 0; i < pool.length; i++) if ((Number(pool[i].fps) || 0) === wantFps) pf.push(pool[i])
        if (pf.length) pool = pf
      }
      if (wantCodec) {
        var pc = []
        for (var j = 0; j < pool.length; j++) if (String(pool[j].codec || '') === wantCodec) pc.push(pool[j])
        if (pc.length) pool = pc
      }
      return pool[0] || list[0] || null
    }

    /** 根据 info + 客户端 pick 状态，算出真正发给 /download 的 pick、已选摘要和可用模式。 */
    function buildSelection(info, p) {
      var assets = (info && info.assets) || {}
      var videos = assets.videos || []
      var audios = assets.audios || []
      var covers = assets.covers || []
      var images = assets.images || []
      var source = (info && info.source) || ''
      var hasVideo = videos.length > 0
      var supportsAudio = info && typeof info.canExtractAudio === 'boolean' ? info.canExtractAudio : source === 'bilibili' || source === 'ytdlp'
      var pureAudio = !hasVideo && Boolean(info && info.hasAudio)
      var hasAttachments = covers.length > 0 || images.length > 0 || Boolean(assets.avatar)
      var modes = []
      if (hasVideo) {
        modes.push('video')
        if (supportsAudio) modes.push('audio')
        if (hasAttachments) modes.push('none')
      } else if (pureAudio) {
        modes.push('audio')
      }
      var mode = p.mode
      if (modes.indexOf(mode) < 0) mode = modes[0] || 'none'
      var groups = qualityGroups(videos)
      var selectedGroup = groups[0] || null
      for (var gi = 0; gi < groups.length; gi++) {
        if (String(groups[gi].key) === String(p.group)) { selectedGroup = groups[gi]; break }
      }
      var pick = {}
      var summary = []
      var selectedVariant = null
      if (mode === 'video') {
        var v = selectedGroup ? pickVariant(selectedGroup.variants, p.fps, p.codec) : null
        if (v) {
          selectedVariant = v
          pick.videoId = v.id
          pick.videoQn = v.qn !== undefined ? v.qn : v.height
          var title = (selectedGroup && selectedGroup.label) || v.groupLabel || v.label || t('videoLabel')
          var detail = ''
          if (Number(v.fps) > 0) detail += ' · ' + v.fps + 'fps'
          if (v.codec) detail += ' · ' + v.codec
          summary.push(t('selectedVideo') + ' ' + title + detail)
        }
      } else if (mode === 'audio') {
        pick.audio = true
        pick.audioMp3 = true
        if (p.audioId) pick.audioId = p.audioId
        summary.push(t('selectedAudio'))
      }
      // 视频模式也始终带上选中的音轨：后端视频路径按 pick.audioId 合流（不是只有“另存音轨”才用）。
      if (mode === 'video' && audios.length && p.audioId) pick.audioId = p.audioId
      if (mode === 'video' && audios.length && (p.extraAudio || p.audioMp3)) {
        pick.audio = true
        if (p.audioMp3) pick.audioMp3 = true
        summary.push(p.audioMp3 ? t('selectedExtraMp3') : t('selectedExtraAudio'))
      }
      var coverIds = []
      var wantedCovers = p.coverIds || []
      for (var ci = 0; ci < wantedCovers.length; ci++) {
        for (var cj = 0; cj < covers.length; cj++) {
          if (covers[cj].id === wantedCovers[ci]) { coverIds.push(wantedCovers[ci]); break }
        }
      }
      if (coverIds.length) {
        pick.cover = true
        pick.coverIds = coverIds
        summary.push(t('selectedCover') + (coverIds.length > 1 ? ' ' + coverIds.length : ''))
      }
      var wantedImages = p.imageIds || []
      var available = new Set(wantedImages.length ? images.map(im => im.id) : [])
      var imageIds = wantedImages.filter(id => available.has(id))
      if (imageIds.length) {
        pick.imageIds = imageIds
        summary.push(t('selectedImages', { n: imageIds.length }))
      }
      if (p.avatar && assets.avatar) { pick.avatar = true; summary.push(t('selectedAvatar')) }
      var hasAny = (mode === 'video' && pick.videoQn !== undefined) || Boolean(pick.audio || pick.audioMp3)
        || coverIds.length > 0 || imageIds.length > 0 || Boolean(pick.avatar)
      return {
        pick: pick, hasAny: hasAny, summary: summary, mode: mode, modes: modes,
        hasVideo: hasVideo, supportsAudio: supportsAudio, pureAudio: pureAudio,
        videos: videos, audios: audios, covers: covers, images: images,
        groups: groups, selectedGroup: selectedGroup, selectedVariant: selectedVariant,
        fpsOptions: fpsValues(selectedGroup ? selectedGroup.variants : []),
        codecOptions: codecValues(selectedGroup ? selectedGroup.variants : []),
      }
    }

    // Never promise a different format when the selected pipeline needs FFmpeg.
    function selectionNotice(sel, source, status) {
      var v = sel.selectedVariant
      if (status && status.ffmpeg && status.ffmpeg.ready === false) {
        if (sel.pick.audioMp3) return { blocked: true, key: 'needMp3' }
        if (v && v.merge) return source === 'bilibili' ? { key: 'splitTracks' } : { blocked: true, key: 'needMux' }
      }
      if (v && v.silent) return { key: 'noAudio' }
      return null
    }

    function filterHistory(items, query) {
      var text = String(query || '').trim().toLowerCase()
      return text ? items.filter(function (item) {
        return String(item.name || item.rel || '').toLowerCase().includes(text)
      }) : items
    }

    // 重试会重放整单：即使旧版服务端把后续失败记为 error，也不能重下已保存的素材。
    function canRetryJob(job) {
      return job && job.status === 'error' && !job.partial && !(job.items || []).some(function (it) { return it.status === 'done' })
    }

    function jobStats(job) {
      var items = job.items || []
      var done = 0, error = 0, working = 0
      var received = 0, total = 0, unmeasured = false, bytes = 0
      for (var i = 0; i < items.length; i++) {
        var it = items[i]
        if (it.status === 'done') done += 1
        else if (it.status === 'error') error += 1
        else working += 1
        var parts = it.parts || []
        var active = it.status !== 'done' && it.status !== 'error'
        if (active && (!parts.length || it.status === 'muxing')) unmeasured = true
        for (var j = 0; j < parts.length; j++) {
          var tt = Number(parts[j].total) || 0
          bytes += Math.max(0, Number(parts[j].received) || 0)
          if (tt <= 0) { if (active) unmeasured = true; continue }
          received += Math.min(tt, Math.max(0, Number(parts[j].received) || 0))
          total += tt
        }
      }
      var pct = null
      if (job.status === 'done') pct = 100
      else if (working && !unmeasured && total > 0) pct = Math.min(99, Math.round(received / total * 100))
      var indeterminate = job.status === 'running' && pct === null
      return { items: items, done: done, error: error, working: working, total: items.length, pct: pct, indeterminate: indeterminate, bytes: bytes }
    }

    // =====================================================================
    // 样式（全部 .vlens-* 命名空间；颜色只用 --dsw-alias-* / color-mix / transparent）
    // =====================================================================

    var CSS = `
.vlens-root { display:flex; flex-direction:column; height:100%; width:100%; min-width:0; min-height:0; container:vlens / inline-size; color:var(--vlens-ink); background:var(--vlens-paper); font-family:inherit; font-size:14px; line-height:1.55; position:relative; font-variant-numeric:tabular-nums;
  /* Paper, text and controls track the host's theme. The title is typeset over a permanently shaded print. */
  --vlens-umber:color-mix(in srgb,saddlebrown 52%,black);
  --vlens-clay:color-mix(in srgb,sienna 65%,tan);
  --vlens-ink:color-mix(in srgb,var(--dsw-alias-label-primary) 81%,saddlebrown);
  --vlens-soft:color-mix(in srgb,var(--dsw-alias-label-secondary) 75%,sienna);
  --vlens-paper:color-mix(in srgb,var(--dsw-alias-bg-base) 90%,tan);
  --vlens-film:url('/api/video-lens/courtyard.webp');
  --vlens-chalk:linen;
  --vlens-serif:Georgia,'Times New Roman','Songti SC','STSong','Noto Serif CJK SC',SimSun,serif;
  --vlens-focus:var(--dsw-alias-button-info-fill,var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)));
  --vlens-accent:color-mix(in srgb,var(--vlens-clay) 68%,var(--vlens-ink));
  --vlens-on-accent:var(--vlens-paper);
  --vlens-primary-fill:color-mix(in srgb, var(--vlens-clay) 34%, var(--vlens-ink));
  --vlens-primary-hover:color-mix(in srgb, var(--vlens-clay) 19%, var(--vlens-ink));
  --vlens-hover:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)) 86%,tan);
  --vlens-link:color-mix(in srgb, var(--vlens-clay) 52%, var(--vlens-ink));
  --vlens-error:color-mix(in srgb, var(--dsw-alias-state-error-primary) 86%, var(--dsw-alias-label-primary));
  --vlens-warn-text:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, var(--dsw-alias-label-primary));
  --vlens-success-text:color-mix(in srgb, var(--dsw-alias-state-success-primary) 48%, var(--dsw-alias-label-primary));
  --vlens-surface:color-mix(in srgb,var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1)) 94%,tan);
  --vlens-border:color-mix(in srgb, var(--vlens-primary-fill) 15%, transparent);
  --vlens-border-strong:color-mix(in srgb, var(--vlens-primary-fill) 32%, transparent); }
.vlens-root *, .vlens-root *::before, .vlens-root *::after { box-sizing:border-box; }
.vlens-root button, .vlens-root input, .vlens-root select, .vlens-root textarea { font:inherit; }
.vlens-root button { cursor:pointer; }
.vlens-root :focus-visible { outline:2px solid var(--vlens-focus); outline-offset:2px; }
.vlens-ico { display:inline-block; flex:none; vertical-align:-2px; }
.vlens-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
.vlens-inline-loading { display:inline-flex; align-items:center; gap:6px; }
.vlens-spinner { width:14px; height:14px; border-radius:50%; border:2px solid currentColor; border-right-color:transparent; animation:vlens-spin .8s linear infinite; display:inline-block; flex:none; opacity:.85; }
@keyframes vlens-spin { to { transform:rotate(360deg); } }
.vlens-skel { background:var(--dsw-alias-bg-layer-2); border-radius:6px; animation:vlens-pulse 1.4s ease-in-out infinite; }
@keyframes vlens-pulse { 0%,100% { opacity:.55; } 50% { opacity:1; } }

.vlens-body { flex:1; min-height:0; overflow:auto; padding:clamp(14px,2.6cqw,36px); padding-bottom:max(28px,env(safe-area-inset-bottom)); scroll-padding:18px 0 116px; }
.vlens-studio { max-width:1160px; margin:auto; }
.vlens-grid { display:grid; gap:20px; grid-template-columns:minmax(0,1fr); align-items:start; }
.vlens-grid.is-ready { grid-template-columns:minmax(0,1.62fr) minmax(330px,1fr); }
.vlens-main-col { display:flex; flex-direction:column; gap:12px; min-width:0; }
.vlens-grid.is-ready .vlens-side { position:sticky; top:0; max-height:calc(100vh - 96px); overflow:auto; }
.vlens-hero { position:relative; isolation:isolate; --inset:clamp(26px,4.1cqw,54px); display:grid; grid-template-columns:minmax(0,1fr) auto; grid-template-rows:minmax(0,1fr) auto auto auto; grid-template-areas:'sky toggle' 'mark mark' 'title title' 'command command'; min-height:clamp(365px,34cqw,430px); color:var(--vlens-chalk); }
.vlens-hero::before { content:''; z-index:-1; position:absolute; grid-area:1/1/4/-1; inset:0; border-radius:18px; background:linear-gradient(0deg,color-mix(in srgb,var(--vlens-umber) 36%,transparent),transparent 68%),var(--vlens-umber) var(--vlens-film) 80% 79%/cover no-repeat; }
@container vlens (min-width:770px) {
  .vlens-hero:not(.is-compact)::before { --vlens-film:url('/api/video-lens/courtyard-wide.webp'); background-position:center,94% 80%; }
}
.vlens-wordmark { grid-area:mark; display:inline-flex; align-items:center; gap:11px; min-width:0; font:600 13px/1.3 var(--vlens-serif); letter-spacing:.075em; text-wrap:balance; }
.vlens-hero:not(.is-compact) .vlens-wordmark { margin-inline:var(--inset); opacity:.85; font-size:clamp(12px,1.26cqw,16px); letter-spacing:.18em; }
.vlens-hero:not(.is-compact) .vlens-wordmark .vlens-ico { display:none; }
.vlens-intro { grid-area:title; margin:10px var(--inset) clamp(27px,3.4cqw,44px); }
.vlens-hero .vlens-title { color:inherit; font:600 clamp(38px,4.5cqw,58px)/1.18 var(--vlens-serif); letter-spacing:.065em; margin:0; text-wrap:balance; }
.vlens-sub { margin:0 0 0 auto; color:var(--vlens-soft); font-size:12px; white-space:nowrap; }
.vlens-hero .vlens-view-toggle { grid-area:toggle; align-self:start; margin:clamp(16px,2cqw,26px); color:var(--vlens-umber); border:1px solid color-mix(in srgb,var(--vlens-chalk) 45%,transparent); background:color-mix(in srgb,var(--vlens-chalk) 80%,transparent); border-radius:999px; min-height:38px; font-size:13px; padding:0 15px; backdrop-filter:blur(10px); }
.vlens-hero .vlens-view-toggle:hover:not(:disabled) { border-color:var(--vlens-chalk); background:var(--vlens-chalk); }
.vlens-hero .vlens-view-toggle:focus-visible { outline-color:var(--vlens-chalk); }
.vlens-hero .vlens-inline { grid-area:command; margin-top:20px; background:var(--vlens-surface); color:var(--vlens-ink); padding:7px 7px 7px 12px; border:1px solid var(--vlens-border-strong); border-radius:14px; box-shadow:0 4px 12px color-mix(in srgb,var(--vlens-umber) 4%,transparent); min-width:0; }
.vlens-hero .vlens-inline:focus-within { outline:2px solid var(--vlens-link); outline-offset:2px; }
.vlens-hero .vlens-url-input, .vlens-hero .vlens-url-input:focus { background:transparent; color:var(--vlens-ink); border:0; box-shadow:none; height:46px; font-size:15px; padding-inline:42px 36px; outline:none; }
.vlens-hero .vlens-url-input::placeholder, .vlens-hero .vlens-input-icon { color:var(--vlens-soft); }
.vlens-hero .vlens-parse-btn { padding:0 24px; border-radius:9px; font-weight:600; font-size:14px; }
.vlens-hero .vlens-parse-btn:disabled { opacity:.8; }
.vlens-parse-text, .vlens-settings-head { display:flex; gap:10px; align-items:center; justify-content:space-between; }
.vlens-hero.is-compact { min-height:auto; grid-template-columns:auto minmax(0,1fr) auto; grid-template-rows:auto; grid-template-areas:'mark command toggle'; padding:18px 24px; gap:22px; align-items:center; }
.vlens-hero.is-compact::before { grid-area:auto; background:linear-gradient(90deg,color-mix(in srgb,var(--vlens-umber) 69%,transparent),transparent 72%),var(--vlens-umber) var(--vlens-film) 70% 72%/cover; border-radius:14px; }
.vlens-hero.is-compact .vlens-inline { margin:0; padding:4px; border-radius:11px; }
.vlens-hero.is-compact .vlens-view-toggle { margin:0; align-self:center; }
.vlens-hero.is-compact .vlens-inline:focus-within { outline-color:var(--vlens-chalk); }
.vlens-hero.is-compact .vlens-url-input { height:38px; }
.vlens-hero.is-compact .vlens-intro { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }

.vlens-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:34px; padding:0 12px; border-radius:8px; border:1px solid var(--vlens-border); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:12.5px; font-weight:500; line-height:1; white-space:nowrap; transition:background-color .14s ease, border-color .14s ease, color .14s ease, opacity .14s ease; }
.vlens-btn:hover:not(:disabled) { background:var(--vlens-hover); border-color:var(--vlens-border-strong); }
.vlens-btn:active:not(:disabled) { transform:translateY(.5px); }
.vlens-btn:disabled { cursor:not-allowed; opacity:.5; }
.vlens-btn-primary { border-color:transparent; background:var(--vlens-primary-fill); color:var(--vlens-on-accent); font-weight:600; }
.vlens-btn-primary:hover:not(:disabled) { background:var(--vlens-primary-hover); border-color:transparent; }
.vlens-btn-ghost { background:transparent; }
.vlens-btn-quiet { background:transparent; border-color:transparent; padding:0 8px; min-height:30px; font-size:12px; color:var(--dsw-alias-label-secondary); }
.vlens-btn-quiet:hover:not(:disabled) { color:var(--dsw-alias-label-primary); background:var(--vlens-hover); border-color:transparent; }
.vlens-btn-sm { min-height:30px; padding:0 10px; font-size:11.5px; border-radius:6px; }

.vlens-card { background:var(--vlens-surface); border:1px solid var(--vlens-border); border-radius:17px; padding:20px; min-width:0; box-shadow:0 4px 18px color-mix(in srgb, var(--vlens-ink) 2%, transparent); }
.vlens-count { font-size:11.5px; color:var(--dsw-alias-label-secondary); font-weight:400; white-space:nowrap; }
.vlens-field-label { display:block; font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); margin:0 0 6px; }
.vlens-inline { display:flex; gap:8px; align-items:stretch; }
.vlens-input-wrap { position:relative; flex:1; min-width:0; display:flex; align-items:center; }
.vlens-input-icon { position:absolute; left:10px; color:var(--dsw-alias-label-secondary); display:inline-flex; pointer-events:none; }
.vlens-input { width:100%; min-width:0; height:38px; padding:0 12px; border-radius:8px; border:1px solid var(--vlens-border); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:13px; outline:none; transition:border-color .14s ease, box-shadow .14s ease; }
.vlens-input-icon ~ .vlens-input { padding-left:34px; }
.vlens-url-input { padding-right:36px; }
.vlens-input-clear { position:absolute; right:6px; top:50%; transform:translateY(-50%); width:26px; height:26px; border:0; background:transparent; color:var(--dsw-alias-label-secondary); border-radius:6px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; }
.vlens-input-clear:hover { background:var(--vlens-hover); color:var(--dsw-alias-label-primary); }
.vlens-input::placeholder { color:var(--dsw-alias-label-secondary); opacity:1; }
.vlens-input:hover { border-color:var(--vlens-border-strong); }
.vlens-input:focus { border-color:var(--vlens-accent); box-shadow:0 0 0 3px color-mix(in srgb, var(--vlens-accent) 16%, transparent); }
.vlens-input[aria-invalid="true"] { border-color:var(--dsw-alias-state-error-primary); }
.vlens-parse-btn { min-height:38px; padding:0 18px; }
.vlens-hint { margin:6px 0 0; font-size:11.5px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.vlens-hint-inline { font-size:11.5px; color:var(--dsw-alias-label-secondary); }

.vlens-skeleton-card { display:flex; gap:12px; align-items:center; margin-top:12px; }
.vlens-skel-cover { width:112px; height:63px; flex:none; border-radius:8px; }
.vlens-skel-lines { flex:1; min-width:0; display:flex; flex-direction:column; gap:8px; }
.vlens-skel-line { height:12px; border-radius:4px; }
.vlens-skel-line.short { width:45%; }
.vlens-skel-line.mid { width:70%; }

.vlens-alert { display:flex; gap:10px; align-items:flex-start; padding:11px 12px; border-radius:10px; border:1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.vlens-alert-icon { color:var(--dsw-alias-state-error-primary); flex:none; margin-top:1px; }
.vlens-alert-body { min-width:0; flex:1; }
.vlens-alert-title { font-size:12.5px; font-weight:600; margin:0; }
.vlens-alert-msg { font-size:12px; margin:3px 0 0; color:var(--dsw-alias-label-secondary); white-space:pre-wrap; overflow-wrap:anywhere; }
.vlens-alert-details { margin-top:6px; font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.vlens-alert-details summary { cursor:pointer; color:var(--dsw-alias-label-primary); }
.vlens-alert-details pre { white-space:pre-wrap; overflow-wrap:anywhere; margin:5px 0 0; font:11.5px/1.5 ui-monospace, Consolas, monospace; max-height:140px; overflow:auto; }
.vlens-alert-actions { display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; }

.vlens-card.vlens-sheet { padding:0; }
.vlens-media { display:flex; gap:18px; align-items:center; padding:20px; }
.vlens-frame { width:34%; max-width:236px; aspect-ratio:16/10; flex:none; }
.vlens-cover-button, .vlens-cover, .vlens-cover-fallback { display:block; position:relative; border-radius:11px; width:100%; height:100%; object-fit:cover; padding:0; border:0; background:var(--dsw-alias-bg-layer-2); }
.vlens-cover-fallback { color:var(--vlens-soft); display:grid; place-items:center; }
.vlens-expand { position:absolute; display:grid; place-items:center; bottom:7px; right:7px; width:28px; height:28px; border-radius:8px; color:var(--vlens-chalk); background:color-mix(in srgb,black 48%,transparent); }
.vlens-cover-button:hover .vlens-expand { background:var(--vlens-primary-fill); color:var(--vlens-on-accent); }
.vlens-preview { position:fixed; margin:auto; inset:0; background:var(--vlens-surface); border-radius:14px; padding:0; border:none; max-width:92vw; max-height:88vh; }
.vlens-preview::backdrop { background:color-mix(in srgb,black 70%,transparent); }
.vlens-preview .vlens-close { position:absolute; top:12px; right:12px; width:44px; min-height:44px; border-radius:50%; z-index:1; }
.vlens-still { display:block; width:auto; height:auto; max-width:92vw; max-height:88vh; object-fit:contain; }
.vlens-preview .vlens-cover-fallback { min-width:200px; min-height:120px; }
.vlens-media-body { flex:1; min-width:0; }
.vlens-media-title { font-size:clamp(17px,1.63cqw,21px); font-weight:650; line-height:1.45; margin:8px 0 0; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere; text-wrap:balance; }
.vlens-media-meta { display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; font-size:12px; color:var(--dsw-alias-label-secondary); }
.vlens-badge { display:inline-flex; align-items:center; gap:4px; padding:1px 7px; border-radius:999px; font-size:11px; line-height:1.5; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); white-space:nowrap; }
.vlens-badge-brand { border-color:color-mix(in srgb, var(--vlens-accent) 35%, transparent); background:color-mix(in srgb, var(--vlens-accent) 10%, transparent); color:var(--dsw-alias-label-primary); }
.vlens-note-line { margin:7px 0 0; font-size:13px; overflow-wrap:anywhere; color:var(--dsw-alias-label-secondary); }

.vlens-picker-block { padding:16px 20px; border-top:1px solid var(--dsw-alias-border-l1); }
.vlens-picker-block:has(.vlens-seg) { padding-top:0; border-top:none; }
.vlens-block-head { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:8px; }
.vlens-block-title { font-size:13px; font-weight:600; margin:0; display:inline-flex; align-items:center; gap:6px; flex-wrap:wrap; }
.vlens-block-titlewrap { display:flex; flex-direction:column; gap:2px; min-width:0; }
.vlens-qgrid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%,132px), 1fr)); gap:9px; }
.vlens-qcard { position:relative; display:flex; flex-direction:column; gap:5px; min-width:0; padding:12px; border:1px solid var(--vlens-border); border-radius:12px; background:transparent; cursor:pointer; overflow-wrap:anywhere; transition:border-color .15s ease, background-color .15s ease, box-shadow .15s ease; }
.vlens-qcard:hover { border-color:var(--vlens-border-strong); }
.vlens-qcard.is-on { border-color:var(--vlens-link); background:color-mix(in srgb, var(--vlens-accent) 7%, var(--vlens-surface)); box-shadow:inset 0 0 0 .5px var(--vlens-link); }
.vlens-qcard .vlens-radio { position:absolute; opacity:0; pointer-events:none; width:1px; height:1px; }
.vlens-qcard:focus-within { outline:2px solid var(--vlens-link); outline-offset:2px; }
.vlens-qrow { display:flex; align-items:center; gap:8px; min-width:0; }
.vlens-qname { display:inline-flex; align-items:baseline; gap:5px; flex-wrap:wrap; min-width:0; color:var(--vlens-ink); }
.vlens-qres { font-size:17px; font-weight:650; letter-spacing:-.01em; line-height:1.3; }
.vlens-estimate { color:var(--vlens-soft); font-size:12px; margin-top:auto; }
.vlens-qlabel { font-size:11.5px; font-weight:500; color:var(--dsw-alias-label-secondary); line-height:1.35; }
.vlens-qcheck { margin-left:auto; width:17px; height:17px; border-radius:50%; border:1.5px solid var(--vlens-border-strong); display:inline-flex; align-items:center; justify-content:center; flex:none; color:transparent; transition:background-color .12s ease, border-color .12s ease; }
.vlens-qcard.is-on .vlens-qcheck { background:var(--vlens-primary-fill); border-color:var(--vlens-primary-fill); color:var(--vlens-on-accent); }
.vlens-qmeta { display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px; min-height:16px; }
.vlens-qcodec { font-size:12px; color:var(--vlens-soft); line-height:1.4; }
.vlens-adv { margin-top:10px; padding-top:8px; border-top:1px dashed var(--vlens-border); }
.vlens-adv > summary { cursor:pointer; display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:11.5px; font-weight:500; color:var(--dsw-alias-label-secondary); user-select:none; }
.vlens-adv > summary:hover { color:var(--dsw-alias-label-primary); }
.vlens-adv > summary::after { content:''; width:6px; height:6px; margin:0 6px 3px auto; border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:rotate(45deg); }
.vlens-adv[open] > summary::after { transform:rotate(225deg); margin-bottom:-3px; }
.vlens-adv-grid { display:flex; flex-wrap:wrap; align-items:flex-end; gap:10px 14px; margin-top:8px; }
.vlens-adv-field { display:flex; flex-direction:column; gap:4px; min-width:0; font-size:11px; color:var(--dsw-alias-label-secondary); }
.vlens-adv-field select { min-width:150px; width:100%; }
.vlens-adv-field select:disabled { opacity:.65; cursor:not-allowed; }
.vlens-chip-tag { font-size:11px; line-height:1.45; padding:0 4px; border-radius:4px; background:color-mix(in srgb, var(--vlens-accent) 16%, transparent); color:var(--dsw-alias-label-primary); white-space:nowrap; }
.vlens-seg { display:flex; flex-wrap:wrap; gap:4px; padding:4px; border-radius:11px; background:var(--vlens-paper); max-width:100%; }
.vlens-seg-item { position:relative; flex:1 1 auto; display:inline-flex; align-items:center; }
.vlens-seg-radio { position:absolute; opacity:0; pointer-events:none; width:1px; height:1px; }
.vlens-seg-btn { display:flex; width:100%; justify-content:center; align-items:center; gap:7px; min-height:37px; padding:0 11px; border-radius:8px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:500; white-space:nowrap; cursor:pointer; transition:background-color .14s ease, color .14s ease, border-color .14s ease; }
.vlens-seg-item:hover .vlens-seg-btn { color:var(--dsw-alias-label-primary); }
.vlens-seg-item.is-on .vlens-seg-btn { background:var(--vlens-surface); color:var(--vlens-primary-fill); border-color:var(--vlens-border); font-weight:600; box-shadow:0 2px 4px color-mix(in srgb,var(--vlens-ink) 6%,transparent); }
.vlens-seg-radio:focus-visible + .vlens-seg-btn { outline:2px solid var(--vlens-link); outline-offset:2px; }
.vlens-check { display:inline-flex; align-items:center; gap:7px; min-height:30px; font-size:12px; color:var(--dsw-alias-label-primary); cursor:pointer; }
.vlens-check input[type="checkbox"] { width:15px; height:15px; margin:0; accent-color:var(--vlens-accent); cursor:pointer; }
.vlens-audio-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; }
.vlens-select { height:36px; padding:0 26px 0 9px; border-radius:8px; border:1px solid var(--vlens-border); background:var(--vlens-paper); color:var(--vlens-ink); font-size:13px; min-width:110px; max-width:100%; outline:none; }
.vlens-select:focus { border-color:var(--vlens-accent); box-shadow:0 0 0 3px color-mix(in srgb, var(--vlens-accent) 16%, transparent); }

.vlens-thumbs { display:grid; grid-template-columns:repeat(auto-fill, minmax(74px, 1fr)); gap:8px; margin-top:8px; }
.vlens-thumb { position:relative; aspect-ratio:1/1; border-radius:8px; overflow:hidden; border:2px solid transparent; background:var(--dsw-alias-bg-layer-2); cursor:pointer; display:block; transition:border-color .12s ease; }
.vlens-thumb:hover { border-color:var(--dsw-alias-border-l2); }
.vlens-thumb.is-on { border-color:var(--vlens-accent); }
.vlens-thumb input { position:absolute; opacity:0; pointer-events:none; width:1px; height:1px; }
.vlens-thumb:focus-within { outline:2px solid var(--vlens-accent); outline-offset:2px; }
.vlens-thumb img, .vlens-thumb-fallback { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); }
.vlens-thumb-idx { position:absolute; left:4px; bottom:4px; font-size:10px; line-height:1.4; padding:0 4px; border-radius:3px; background:color-mix(in srgb, var(--dsw-alias-bg-base) 78%, transparent); color:var(--dsw-alias-label-primary); }
.vlens-thumb-check { position:absolute; top:4px; right:4px; width:18px; height:18px; border-radius:50%; display:flex; align-items:center; justify-content:center; background:var(--vlens-accent); color:var(--vlens-on-accent); }
.vlens-thumb-more { margin-top:8px; }

.vlens-inline-actions { display:inline-flex; align-items:center; gap:10px; flex-wrap:wrap; }
.vlens-inline-link { background:none; border:0; padding:3px 0; min-height:26px; display:inline-flex; align-items:center; font-size:11.5px; color:var(--vlens-link); cursor:pointer; white-space:nowrap; }
.vlens-inline-link:hover { text-decoration:underline; }
.vlens-subblock { margin-bottom:10px; }
.vlens-subblock:last-child { margin-bottom:0; }
.vlens-subblock-title { font-size:11.5px; font-weight:600; color:var(--dsw-alias-label-secondary); margin:0 0 6px; }
.vlens-cover-opts { display:flex; flex-wrap:wrap; gap:8px; }
.vlens-cover-opt { position:relative; display:inline-flex; align-items:center; gap:7px; min-height:44px; max-width:100%; overflow-wrap:anywhere; padding:4px 8px 4px 4px; border:1px solid var(--vlens-border); border-radius:8px; background:var(--vlens-paper); cursor:pointer; font-size:12px; }
.vlens-cover-opt.is-on { border-color:var(--vlens-accent); background:color-mix(in srgb, var(--vlens-accent) 10%, transparent); }
.vlens-cover-opt.is-on .vlens-ico { color:var(--vlens-accent); }
.vlens-cover-opt input { position:absolute; opacity:0; pointer-events:none; width:1px; height:1px; }
.vlens-cover-opt:focus-within { outline:2px solid var(--vlens-accent); outline-offset:2px; }
.vlens-cover-opt img, .vlens-cover-thumb-fallback { width:56px; height:32px; object-fit:cover; border-radius:5px; display:block; flex:none; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); align-items:center; justify-content:center; }
.vlens-cover-thumb-fallback { display:flex; }
.vlens-avatar-check { margin-top:2px; }
.vlens-avatar-img, .vlens-avatar-fallback { width:24px; height:24px; border-radius:50%; object-fit:cover; display:block; flex:none; background:var(--dsw-alias-bg-layer-2); }
.vlens-avatar-fallback { display:flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); }

.vlens-actionbar { position:sticky; bottom:max(8px,env(safe-area-inset-bottom)); z-index:3; display:flex; align-items:center; justify-content:space-between; gap:14px; padding:12px 14px 12px 18px; border-radius:15px; border:1px solid var(--vlens-border); background:var(--vlens-surface); box-shadow:0 5px 22px color-mix(in srgb, var(--vlens-ink) 10%, transparent); }
.vlens-actionbar .vlens-btn-primary { min-height:44px; padding:0 19px; border-radius:10px; font-size:14px; }
.vlens-action-info { min-width:0; flex:1; display:flex; flex-direction:column; gap:2px; }
.vlens-action-summary { font-size:12px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; line-height:1.45; }
.vlens-action-summary strong { color:var(--dsw-alias-label-primary); font-weight:600; }
.vlens-action-buttons { display:flex; align-items:center; gap:8px; flex:none; }
.vlens-action-note { font-size:11.5px; line-height:1.45; margin:0; overflow-wrap:anywhere; color:var(--dsw-alias-label-secondary); }
.vlens-action-note.is-error, .vlens-inline-error { color:var(--vlens-error); }
.vlens-action-note.is-ok { color:var(--vlens-success-text); }
.vlens-action-note.is-warn, .vlens-job-item-note { color:var(--vlens-warn-text); font-size:12px; }

.vlens-side.vlens-card { padding:0 22px 16px; container:activity / inline-size; }
.vlens-panel-head { display:flex; align-items:center; gap:24px; border-bottom:1px solid var(--vlens-border); margin-bottom:12px; min-width:0; }
.vlens-root .vlens-switch { position:relative; display:flex; gap:8px; align-items:center; justify-content:center; background:transparent; color:var(--vlens-soft); border:0; font-weight:550; font-size:14px; line-height:1.35; min-height:59px; padding:0; }
.vlens-switch[aria-pressed=true], .vlens-switch:hover { color:var(--vlens-ink); }
.vlens-switch::after { content:''; position:absolute; height:2px; background:var(--vlens-primary-fill); inset:auto 0 -1px; border-radius:2px; transform:scaleX(0); transition:transform .18s ease; }
.vlens-switch[aria-pressed=true]::after { transform:scaleX(1); }
.vlens-number { border-radius:6px; padding:1px 6px; background:var(--dsw-alias-bg-layer-2); font-size:11px; }
.vlens-number.is-live { color:var(--vlens-link); background:color-mix(in srgb,var(--vlens-accent) 12%,transparent); }
.vlens-reload { margin-left:auto; width:36px; min-height:36px; flex:none; }
.vlens-search { margin:16px 0; max-width:420px; }
.vlens-search input { padding-right:40px; background:var(--vlens-paper); color:var(--vlens-ink); }
.vlens-empty { display:flex; flex-direction:column; align-items:center; text-align:center; gap:7px; padding:clamp(16px,1.6cqw,22px) 8px; color:var(--vlens-soft); }
.vlens-arch { color:var(--vlens-accent); margin-bottom:6px; }
.vlens-empty-title { margin:0; font:600 18px/1.45 var(--vlens-serif); letter-spacing:.05em; color:var(--vlens-ink); }
.vlens-empty-desc { margin:0; font-size:13px; line-height:1.6; max-width:310px; }
.vlens-history-save { padding:10px 4px 17px; }
.vlens-history-save-row { display:flex; align-items:center; gap:13px; min-width:0; }
.vlens-history-save-icon { gap:7px; align-items:center; display:inline-flex; flex:none; font-size:13px; font-weight:500; }
.vlens-history-save-row .vlens-btn-quiet { color:var(--vlens-link); font-size:13px; }
.vlens-history-save-text { min-width:0; color:var(--vlens-soft); font-size:13px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; direction:rtl; text-align:left; unicode-bidi:plaintext; }
.vlens-history-save-ok { flex:none; display:inline-flex; align-items:center; gap:3px; font-size:11px; color:var(--vlens-success-text); }
.vlens-history-save-edit { display:flex; flex-direction:column; gap:5px; }
.vlens-history-save-line { display:flex; align-items:center; gap:6px; min-width:0; flex-wrap:wrap; }
.vlens-history-save-line .vlens-input { flex:1; min-width:120px; height:32px; font-size:12px; }
.vlens-history-save-line .vlens-btn { flex:none; }
.vlens-history-save-hint { margin:0; font-size:11px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.vlens-history-save-error { margin:0; font-size:11.5px; line-height:1.45; color:var(--vlens-error); overflow-wrap:anywhere; }
.vlens-queue-list { display:flex; flex-direction:column; }
.vlens-job { padding:12px 0; overflow-wrap:anywhere; }
.vlens-job + .vlens-job { border-top:1px solid var(--vlens-border); }
.vlens-job-top { display:flex; align-items:center; gap:8px; min-width:0; }
.vlens-job-title { flex:1; min-width:0; font-size:14px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vlens-status { display:inline-flex; align-items:center; gap:4px; font-size:11px; white-space:nowrap; flex:none; color:var(--dsw-alias-label-secondary); }
.vlens-status.is-running { color:var(--vlens-link); }
.vlens-status.is-success { color:var(--vlens-success-text); }
.vlens-status.is-warn { color:var(--vlens-warn-text); }
.vlens-status.is-error { color:var(--vlens-error); }
.vlens-status.is-idle { color:var(--dsw-alias-label-secondary); }
.vlens-status .vlens-spinner { width:11px; height:11px; border-width:1.5px; }
.vlens-bar { height:6px; border-radius:999px; background:color-mix(in srgb, var(--vlens-accent) 14%, var(--dsw-alias-bg-layer-1)); overflow:hidden; margin-top:8px; position:relative; }
.vlens-bar-fill { height:100%; background:var(--vlens-accent); border-radius:999px; transition:width .2s ease; }
.vlens-bar.is-indeterminate .vlens-bar-fill { width:35%; position:absolute; animation:vlens-indet 1.1s ease-in-out infinite; }
@keyframes vlens-indet { from { left:-35%; } to { left:100%; } }
.vlens-job-meta { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:7px; font-size:12px; color:var(--vlens-soft); }
.vlens-job-items { margin-top:6px; display:flex; flex-direction:column; gap:3px; }
.vlens-job-items.is-scroll { max-height:160px; overflow-y:auto; padding-right:2px; }
.vlens-job-item { display:flex; align-items:center; gap:6px; font-size:12px; color:var(--vlens-soft); min-width:0; flex-wrap:wrap; }
.vlens-job-item-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.vlens-job-item.is-error .vlens-job-item-label { color:var(--vlens-error); }
.vlens-job-item-error { max-width:45%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--vlens-error); }
.vlens-job-error { margin-top:6px; font-size:11.5px; line-height:1.45; color:var(--vlens-error); overflow-wrap:anywhere; }
.vlens-job-actions { display:flex; align-items:center; gap:6px; margin-top:7px; flex-wrap:wrap; }
.vlens-inline-error { font-size:11.5px; line-height:1.45; margin:0 0 8px; display:flex; gap:6px; align-items:flex-start; overflow-wrap:anywhere; }
.vlens-history-list { display:flex; flex-direction:column; margin:0 -4px; padding:0 4px; }
.vlens-history-more { margin-top:6px; }
.vlens-recovery { display:flex; flex-direction:column; gap:8px; margin:2px 0 10px; padding:10px; border-radius:10px; background:var(--vlens-hover); font-size:12px; overflow-wrap:anywhere; }
.vlens-recovery .vlens-input { width:100%; min-width:0; }
.vlens-recovery-url { user-select:text; direction:ltr; }
.vlens-recovery-actions { display:flex; flex-wrap:wrap; gap:6px; }
.vlens-recovery-actions .vlens-btn { min-height:34px; max-width:100%; white-space:normal; }
.vlens-missing { color:var(--vlens-warn-text); font-size:12px; overflow-wrap:anywhere; }
.vlens-origin-toggle { max-width:100%; white-space:normal; line-height:1.4; }
.vlens-history-views, .vlens-file-actions { display:flex; align-items:center; flex-wrap:wrap; gap:4px; }
.vlens-history-views .vlens-btn { flex:1; white-space:normal; line-height:1.3; }
.vlens-history-views [aria-pressed=true] { background:var(--vlens-hover); color:var(--vlens-link); border-color:currentColor; }
.vlens-file-actions { justify-content:flex-end; }
.vlens-file-actions .vlens-btn { padding-inline:7px; }
.vlens-remove-dialog { box-sizing:border-box; width:min(440px,94vw); max-height:90dvh; overflow:auto; margin:auto; padding:20px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1); border:1px solid var(--vlens-border); border-radius:16px; font-size:14px; }
.vlens-remove-dialog::backdrop { background:color-mix(in srgb,black 42%,transparent); }
.vlens-remove-dialog h2 { margin:0; font-size:16px; }
.vlens-remove-path { overflow-wrap:anywhere; user-select:text; unicode-bidi:plaintext; }
.vlens-remove-choice { display:flex; gap:10px; align-items:flex-start; padding:10px 4px; border-top:1px solid var(--vlens-border); cursor:pointer; }
.vlens-remove-choice small { display:block; margin-top:3px; color:var(--dsw-alias-label-secondary); font-size:12px; }
.vlens-remove-choice:has(:disabled) { color:var(--dsw-alias-label-secondary); cursor:default; }
.vlens-remove-dialog .vlens-file-actions { margin-top:12px; gap:10px; }
.vlens-remove-dialog .vlens-btn:last-child:not(:disabled) { color:var(--vlens-error); border-color:currentColor; }
@container activity (max-width: 480px) {
  .vlens-file-row { flex-wrap:wrap; }
  .vlens-file-row > .vlens-file-actions { flex-basis:100%; }
}
.vlens-history-group { font-size:11px; color:var(--dsw-alias-label-secondary); font-weight:600; margin:8px 0 2px; }
.vlens-history-group:first-child { margin-top:0; }
.vlens-file-row { display:flex; align-items:center; gap:13px; padding:10px 6px; border-radius:10px; min-width:0; }
.vlens-file-row:hover { background:var(--vlens-hover); }
.vlens-file-icon { flex:none; width:38px; height:38px; border-radius:11px; display:grid; place-items:center; color:var(--vlens-link); background:color-mix(in srgb,currentColor 9%,transparent); }
.vlens-file-icon.is-audio { color:var(--vlens-warn-text); }
.vlens-file-icon.is-image { color:var(--vlens-success-text); }
.vlens-file-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:1px; }
.vlens-file-name { font-size:14px; font-weight:500; color:var(--dsw-alias-label-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vlens-file-meta { font-size:12px; color:var(--dsw-alias-label-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vlens-row-error { font-size:11px; color:var(--vlens-error); margin:0 0 4px 36px; overflow-wrap:anywhere; }

.vlens-settings-wrap { max-width:780px; margin:0 auto; display:flex; flex-direction:column; gap:16px; padding-bottom:28px; }
.vlens-settings-title { margin:0; font-size:15px; font-weight:600; }
.vlens-settings-desc { margin:4px 0 0; font-size:12px; color:var(--dsw-alias-label-secondary); }
.vlens-settings-card { padding:16px; }
.vlens-settings-card-title { margin:0 0 2px; font-size:13px; font-weight:600; }
.vlens-setting-row { display:grid; grid-template-columns:150px minmax(0,1fr); gap:8px 14px; padding:12px 0; border-top:1px solid var(--dsw-alias-border-l1); align-items:start; }
.vlens-setting-row:first-of-type { border-top:0; padding-top:2px; }
.vlens-setting-label { padding-top:7px; font-size:12px; font-weight:600; }
.vlens-setting-control { min-width:0; display:flex; flex-direction:column; gap:6px; }
.vlens-setting-line { display:flex; align-items:center; gap:8px; min-width:0; }
.vlens-setting-line .vlens-input { height:34px; font-size:12.5px; }
.vlens-setting-hint { font-size:11.5px; color:var(--dsw-alias-label-secondary); margin:0; line-height:1.5; }
.vlens-settings-card > .vlens-setting-hint, .vlens-settings-card > .vlens-login-row { margin-bottom:8px; }
.vlens-setting-saved { font-size:11px; color:var(--vlens-success-text); display:inline-flex; align-items:center; gap:4px; }
.vlens-dot { width:7px; height:7px; border-radius:50%; display:inline-block; flex:none; background:var(--dsw-alias-state-idle-primary); }
.vlens-dot.is-success { background:var(--dsw-alias-state-success-primary); }
.vlens-dot.is-warn { background:var(--dsw-alias-state-warn-primary); }
.vlens-dot.is-error { background:var(--dsw-alias-state-error-primary); }
.vlens-dot.is-brand { background:var(--vlens-accent); }
.vlens-login-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.vlens-login-note { font-size:11.5px; color:var(--vlens-success-text); }
.vlens-qr-box { display:flex; gap:14px; align-items:flex-start; padding:12px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); margin-top:8px; }
.vlens-qr-img { width:140px; height:140px; border-radius:8px; display:block; flex:none; background:var(--dsw-alias-bg-layer-1); padding:4px; }
.vlens-qr-info { min-width:0; display:flex; flex-direction:column; gap:6px; }
.vlens-engine-row { display:flex; align-items:center; gap:8px; font-size:12px; padding:5px 0; min-width:0; flex-wrap:wrap; }
.vlens-engine-name { font-weight:600; min-width:52px; }
.vlens-engine-path { color:var(--dsw-alias-label-secondary); font:11px/1.5 ui-monospace, Consolas, monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }

.vlens-settings-head { padding:16px 0; color:var(--vlens-primary-fill); }
.vlens-settings-wrap .vlens-settings-card { padding:20px 22px; }
.vlens-settings-wrap .vlens-settings-card-title { font-size:16px; margin-bottom:10px; }
.vlens-root .vlens-adv > summary, .vlens-root .vlens-inline-link { min-height:32px; font-size:13px; }
.vlens-root .vlens-input-clear { width:32px; height:32px; right:3px; }
@container activity (max-width:440px) {
  .vlens-panel-head { gap:16px; }
  .vlens-root .vlens-switch { gap:5px; font-size:13px; min-height:53px; }
  .vlens-locate > span:not(.vlens-spinner) { display:none; }
  .vlens-job-top { flex-wrap:wrap; }
  .vlens-job-title { flex:1 0 100%; }
  .vlens-job-top .vlens-btn { margin-left:auto; }
  .vlens-file-row { padding-inline:0; gap:9px; }
}
@container activity (max-width:330px) {
  .vlens-switch .vlens-ico { display:none; }
  .vlens-panel-head { gap:12px; }
}
@container vlens (max-width:900px) {
  .vlens-grid.is-ready { grid-template-columns:minmax(0,1fr); }
  .vlens-grid.is-ready .vlens-side { position:static; max-height:none; overflow:visible; }
  .vlens-sub { display:none; }
  .vlens-hero.is-compact { padding:16px; gap:14px; }
  .vlens-hero.is-compact .vlens-wordmark { font-size:0; gap:0; }
}
@container vlens (max-width:630px) {
  .vlens-hero { --inset:22px; min-height:clamp(305px,89cqw,375px); }
  .vlens-hero::before { background-position:center,80% 67%; border-radius:14px; }
  .vlens-hero.is-compact { grid-template-columns:minmax(0,1fr) auto; grid-template-rows:auto auto; grid-template-areas:'mark toggle' 'command command'; padding:12px 14px 15px; gap:9px; }
  .vlens-hero.is-compact .vlens-wordmark { font-size:12px; gap:7px; }
  .vlens-hero .vlens-view-toggle { width:40px; min-height:40px; padding:0; }
  .vlens-hero .vlens-view-toggle span, .vlens-parse-text svg { display:none; }
  .vlens-hero .vlens-inline { margin-top:14px; padding:4px; gap:2px; border-radius:12px; }
  .vlens-hero .vlens-parse-btn { padding:0 12px; font-size:13px; }
  .vlens-hero .vlens-url-input, .vlens-hero .vlens-url-input:focus { font-size:13px; padding-inline:10px 4px; min-height:44px; }
  .vlens-hero .vlens-input-wrap .vlens-input-icon { display:none; }
  .vlens-hero .vlens-url-input:not(:placeholder-shown) { padding-right:34px; }
  .vlens-history-save-row { gap:6px; }
  .vlens-media { gap:13px; padding:15px; }
  .vlens-media-title { font-size:16px; margin-top:5px; }
  .vlens-frame { aspect-ratio:1; }
  .vlens-note-line { margin-top:4px; }
  .vlens-picker-block { padding:14px; }
  .vlens-card.vlens-side, .vlens-settings-wrap .vlens-settings-card { padding-inline:14px; }
  .vlens-actionbar { padding:10px 12px; gap:10px; }
  .vlens-actionbar .vlens-btn-primary { padding:0 12px; }
  .vlens-adv-field, .vlens-adv-field select { width:100%; min-width:0; }
  .vlens-seg-btn { padding:0 7px; font-size:12px; }
  .vlens-seg-btn svg { display:none; }
  .vlens-setting-row { grid-template-columns:minmax(0,1fr); gap:4px; }
  .vlens-setting-label { padding-top:0; }
  .vlens-qr-box { flex-direction:column; align-items:center; }
}
@container vlens (max-width:410px) {
  .vlens-hero .vlens-url-input::placeholder { text-overflow:ellipsis; }
  .vlens-hero .vlens-parse-btn { padding:0 9px; }
  .vlens-hero .vlens-title { font-size:clamp(27px,9cqw,36px); }
  .vlens-qgrid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .vlens-qcard { padding:10px; }
  .vlens-qrow { gap:4px; }
  .vlens-actionbar .vlens-btn-primary svg { display:none; }
}
@media (pointer:coarse) {
  .vlens-root :is(.vlens-btn,.vlens-seg-btn,.vlens-select,.vlens-check,.vlens-inline-link,.vlens-adv > summary) { min-height:44px; }
  .vlens-root :is(.vlens-view-toggle,.vlens-reload,.vlens-locate,.vlens-input-clear) { min-width:44px; min-height:44px; }
  .vlens-root .vlens-input { min-height:44px; font-size:16px; }
}
@media (forced-colors:active) {
  .vlens-switch[aria-pressed=true], .vlens-seg-item.is-on .vlens-seg-btn, .vlens-qcard.is-on { outline:2px solid Highlight; outline-offset:-3px; }
}
@media (prefers-reduced-motion:reduce) {
  .vlens-root *, .vlens-root *::after { animation:none !important; transition:none !important; }
  .vlens-skel { animation:none; opacity:.75; }
  .vlens-bar-fill, .vlens-btn, .vlens-chip, .vlens-thumb, .vlens-input, .vlens-select { transition:none; }
  .vlens-bar.is-indeterminate .vlens-bar-fill { animation:none; left:0; }
}
`

    // =====================================================================
    // 组件
    // =====================================================================

    function SidebarIcon() {
      return icon('download', 18)
    }

    // Native dialog handles focus trapping, Escape and returning to the opener.
    function CoverPreview(props) {
      var modal = useRef(null)
      return h('div', { className: 'vlens-frame' },
        h('button', { type: 'button', className: 'vlens-cover-button', 'aria-label': t('preview'), 'aria-haspopup': 'dialog',
          onClick: function () { modal.current.showModal() } },
          h(SafeImg, { src: props.src, alt: t('coverAlt'), className: 'vlens-cover', fallbackClass: 'vlens-cover-fallback' }),
          h('span', { className: 'vlens-expand' }, icon('expand', 14))),
        h('dialog', { ref: modal, className: 'vlens-preview', 'aria-label': t('preview'),
          onClick: function (e) { if (e.target === e.currentTarget) modal.current.close() } },
          h('button', { type: 'button', className: 'vlens-btn vlens-close', 'aria-label': t('closePreview'),
            onClick: function () { modal.current.close() } }, icon('x', 18)),
          h(SafeImg, { src: props.src, alt: t('coverAlt'), className: 'vlens-still', fallbackClass: 'vlens-cover-fallback' })))
    }

    // 每个领域独占一个作用域。请求和延迟回调共用槽位：刷新会替换旧请求或
    // 定时器；写操作先查 busy，覆盖 React 提交禁用状态前的重复点击。
    function createTasks() {
      var slots = new Map()
      function cancel(key) {
        var slot = slots.get(key)
        if (slot && slot.timer != null) clearTimeout(slot.timer)
        slots.delete(key)
      }
      function replace(key) {
        cancel(key)
        var slot = {}
        slots.set(key, slot)
        return slot
      }
      function run(key, request, success, failure) {
        var slot = replace(key)
        request.then(function (result) {
          if (slots.get(key) === slot) success(result)
        }).catch(function (error) {
          if (slots.get(key) === slot) failure(String((error && error.message) || error))
        }).finally(function () {
          // 回调可能已经派发下一次请求（选目录→保存）或安排下一次轮询。
          if (slots.get(key) === slot) slots.delete(key)
        })
      }
      function after(key, ms, callback) {
        var slot = replace(key)
        slot.timer = setTimeout(function () {
          if (slots.get(key) !== slot) return
          slots.delete(key)
          callback()
        }, ms)
      }
      // Live request cursors belong to this mount, not to an old render's callbacks.
      function dispose() { slots.forEach(function (_, key) { cancel(key) }); scope.live = {} }
      var scope = { run, after, cancel, dispose, live: {}, busy: function (key) { return slots.has(key) } }
      return scope
    }

    function bindDomain(state, set, tasks) {
      function patch(update) {
        set(function (prev) {
          var changes = typeof update === 'function' ? update(prev) : update
          return changes ? Object.assign({}, prev, changes) : prev
        })
      }
      return { state, patch, tasks }
    }

    function useDomain(initial) {
      var [state, set] = useState(initial)
      var [tasks] = useState(createTasks)
      useEffect(function () { return tasks.dispose }, [tasks])
      return bindDomain(state, set, tasks)
    }

    // 历史和队列共用按路径定位的结果；目录变化只重置历史，不丢弃队列。
    function historyState() {
      return {
        history: [], historyLoaded: false, historyLoading: false, historyErr: '', historyShown: 60,
        historyFilter: '', openActions: new Map(), historyOffset: 0, historyMore: false, historyDir: '',
        recovery: {}, recoveryNote: '', historyView: 'local', historyWarning: '', removal: null, hasRetained: false,
      }
    }
    function historyKey(item) { return item.recordId || (item.downloadOnly ? item.downloadId || item.rowId : item.path) }
    function removalChoices(item) {
      return [
        ['file', 'removeFile', item.missing && 'missingFile'],
        ['records', 'removeRecords', item.unrecorded && 'noRecord'],
      ].map(function ([target, label, reason]) {
        return { target, label, reason: item.unsafe ? 'unsafeRow' : item.rowId ? reason : 'invalidRow' }
      })
    }
    function createHistoryController({ state, patch, tasks }, submittedJob, useSource, keepHistoryOpen) {
      function loadHistory(append) {
        // Collapse concurrent completion signals into one trailing read, even
        // during pagination. Explicit navigation still supersedes the old view.
        if (append === 'auto' && tasks.busy('history')) { tasks.live.dirty = true; return }
        tasks.live.dirty = false
        var offset = append === true ? state.historyOffset : 0
        // Queue polling may call an earlier render's loadHistory. Read the live view.
        var current = tasks.live.historyView || state.historyView
        var view = current === 'downloads' ? '' : current === 'retained' ? '&view=retained' : '&view=local'
        // Refresh the requested depth; never splice stale tickets from an old tail.
        var depth = append === 'auto' ? tasks.live.depth || 200 : offset + 200
        tasks.live.depth = depth
        var entries = offset ? new Map(state.history.map(function (f) { return [historyKey(f), f] })) : new Map()
        patch({ historyLoading: true, historyErr: '' })
        function finish(changes) {
          tasks.cancel('history')
          patch({ ...changes, historyLoaded: true, historyLoading: tasks.live.dirty })
          if (tasks.live.dirty) loadHistory('auto')
        }
        function failed(message) { finish({ historyErr: message }) }
        function read(start, directory, warning) {
          var limit = Math.min(500, depth - start)
          tasks.run('history', getJson('/history?limit=' + limit + view + (start ? '&offset=' + start : '')), function (r) {
            if (!r || !r.ok) { failed((r && r.message) || t('historyLoadFailed')); return }
            var page = Array.isArray(r.items) ? r.items : []
            var dir = r.downloadDir || '', next = start + page.length
            if (start && directory !== dir) { reloadDirectory(); return }
            page.forEach(function (f) { entries.set(historyKey(f), f) })
            if (r.more && page.length === limit && next < depth) { read(next, dir, r.warning || warning); return }
            finish({ history: Array.from(entries.values()), historyErr: '',
              historyWarning: r.warning || warning, hasRetained: !!r.hasRetained,
              historyOffset: next, historyMore: !!r.more && !!page.length, historyDir: dir })
          }, failed)
        }
        read(offset, state.historyDir, offset ? state.historyWarning : '')
      }
      function reloadDirectory() {
        tasks.cancel('recovery')
        tasks.cancel('remove')
        tasks.live.directory = {}
        patch({ ...historyState(), historyView: tasks.live.historyView || state.historyView })
        loadHistory()
      }
      function changeHistoryView(view) {
        if (view === state.historyView || tasks.busy('recovery') || tasks.busy('remove')) return
        keepHistoryOpen()
        tasks.live.historyView = view
        reloadDirectory()
      }
      function confirmRemoval(dialog) {
        var draft = state.removal
        if (!draft || draft.busy || tasks.busy('remove') || tasks.busy('recovery')) return
        var { item, file, records } = draft
        if (draft.review || (!file && !records) || removalChoices(item).some(choice => draft[choice.target] && choice.reason)) return
        var target = file && records ? 'both' : file ? 'file' : 'records'
        function failed(message) {
          var review = target === 'both'
          patch({ removal: { ...draft, review, error: message || t('recoveryError') } })
          if (review) loadHistory()
        }
        patch({ removal: { ...draft, busy: true, error: '' } })
        tasks.run('remove', post('/recover', { action: 'remove', target, rowId: item.rowId, confirm: true }), function (r) {
          if (!r?.ok) { failed(r?.message); return }
          dialog?.close()
          dialog?.closest?.('section')?.querySelector('.vlens-history-views [aria-pressed="true"]')?.focus()
          patch({ removal: null, recovery: {}, recoveryNote: t(target + 'Removed') })
          loadHistory()
        }, failed)
      }
      function showRecovery(key, mode, value) {
        if (tasks.busy('recovery')) return
        patch({ recovery: key ? { key, mode, value: value || '' } : {}, recoveryNote: '' })
      }
      function recover(action) {
        var draft = state.recovery
        if (!draft.key || tasks.busy('recovery') || !['legacy', 'fetch', 'relink'].includes(action)) return
        if (action !== 'legacy' && !state.history.some(f => f.recordId === draft.key && f.missing)) return
        var body = action === 'legacy' ? { action, text: draft.value.trim() } : { action, id: draft.key }
        if (action === 'relink') body.path = draft.value.trim()
        function failed(message) { patch({ recovery: { ...draft, error: message || t('recoveryError') } }) }
        patch({ recovery: { ...draft, busy: true, error: '' }, recoveryNote: '' })
        tasks.run('recovery', post('/recover', body), function (r) {
          if (!r?.ok || (action === 'fetch' && !r.job?.id) || (action === 'legacy' && !r.url)) { failed(r?.message); return }
          if (action === 'legacy') { patch({ recovery: { ...draft, error: '', url: r.url } }); return }
          if (action === 'fetch') { patch({ recovery: {} }); submittedJob(r.job.id, body); return }
          patch({ recovery: {}, recoveryNote: t('linkedFile') })
          loadHistory()
        }, failed)
      }
      function copySource(url) {
        function note(key) { patch(function (prev) {
          return prev.recovery === state.recovery ? { recovery: { ...prev.recovery, copy: t(key) } } : null
        }) }
        try { navigator.clipboard.writeText(url).then(function () { note('copiedOrigin') }, function () { note('copyManually') }) }
        catch (_) { note('copyManually') }
      }
      function openFile(p) {
        var key = 'open:' + p
        if (tasks.busy(key)) return
        var directory = tasks.live.directory
        var pending = { busy: true }
        function update(action) {
          patch(function (prev) {
            if (action !== pending && prev.openActions.get(p) !== pending) return null
            var actions = new Map(prev.openActions)
            if (action) actions.set(p, action); else actions.delete(p)
            return { openActions: actions }
          })
        }
        update(pending)
        tasks.run(key, post('/open', { path: p }), function (r) {
          update(r && r.ok ? null : { error: (r && r.message) || t('openFailed') })
          if (!r?.ok && directory === tasks.live.directory && state.history.some(f => f.path === p && f.recordId)) loadHistory('auto')
        }, function (message) { update({ error: t('openFailed') + '：' + message }) })
      }
      return { state, patch, loadHistory, changeHistoryView, confirmRemoval, reloadDirectory, openFile, showRecovery, recover, useSource, copySource }
    }

    // 队列只依赖一个历史刷新命令。轮询回调不读上一次渲染的任务快照。
    function queueState() {
      return {
        jobs: [], jobsLoaded: false, jobsErr: '', jobExpand: {},
        retryPayloads: new Map(), jobActions: new Map(), activity: '',
      }
    }
    function reconcileJobs(prev, jobs) {
      var payloads = new Map(prev.retryPayloads), actions = new Map(), expanded = {}
      var retryable = new Set()
      jobs.forEach(function (j) {
        if (prev.jobExpand[j.id]) expanded[j.id] = true
        if (j.status === 'running' || canRetryJob(j)) retryable.add(j.id)
        var action = prev.jobActions.get(j.id)
        if (action && j.status !== 'canceled' && !(action.busy === 'cancel' && j.status !== 'running')) actions.set(j.id, action)
      })
      payloads.forEach(function (_, id) { if (!retryable.has(id)) payloads.delete(id) })
      return { jobs, jobsLoaded: true, jobsErr: '', retryPayloads: payloads, jobActions: actions, jobExpand: expanded }
    }
    function validJob(row) {
      return typeof row?.id === 'string' && !!row.id && ['running', 'done', 'canceled', 'error'].includes(row.status) &&
        Array.isArray(row.items) && row.items.every(it => it && typeof it.status === 'string' &&
          Array.isArray(it.parts) && it.parts.every(part => part && typeof part === 'object'))
    }
    // A short response must cover the exact ordered set of running rows. Compare
    // their entire public values, including nested parts, item notes and errors.
    function mergeActive(jobs, active) {
      var next = jobs, at = 0
      for (var i = 0; i < jobs.length; i++) {
        var old = jobs[i]
        if (old.status !== 'running') continue
        var row = active[at++]
        if (!validJob(row) || row.id !== old.id || row.status !== 'running') return null
        if (JSON.stringify(row) === JSON.stringify(old)) continue
        if (next === jobs) next = jobs.slice()
        next[i] = row
      }
      return at === active.length ? next : null
    }
    function createQueueController({ state: s, patch, tasks }, loadHistory) {
      // Relative dates still advance on idle polls, but only for visible rows.
      function watchHistory(visible) { tasks.live.minute = visible ? Math.floor(Date.now() / 60000) : null }
      function loadJobs() {
        var base = tasks.live.snapshot
        function failed(message) {
          tasks.live.snapshot = null
          // Retry an invalid patch once, unconditionally. Never loop on a bad
          // full response or silently retry an authentication refusal.
          if (base && message !== t('loginRequired') && message !== t('ownerRequired')) { loadJobs(); return }
          patch({ jobsLoaded: true, jobsErr: message })
          tasks.after('jobs', 15000, loadJobs)
        }
        tasks.run('jobs', getJson('/jobs' + (base ? '?revision=' + base.revision : '')), function (r) {
          if (!r || !r.ok) { failed((r && r.message) || t('queueLoadFailed')); return }
          if (r.active !== undefined) {
            var merged = base && r.revision === base.revision && r.jobs === undefined && Array.isArray(r.active) && mergeActive(base.jobs, r.active)
            if (!merged) { failed(t('queueLoadFailed')); return }
            if (merged !== base.jobs) {
              tasks.live.snapshot = { revision: base.revision, jobs: merged }
              patch({ jobs: merged })
            } else if (tasks.live.minute != null && tasks.live.minute !== Math.floor(Date.now() / 60000)) {
              watchHistory(true)
              patch({})
            }
            tasks.after('jobs', r.active.length ? 1200 : 15000, loadJobs)
            return
          }
          var jobs = r.jobs
          if (!Array.isArray(jobs) || (r.revision !== undefined && (typeof r.revision !== 'string' ||
            !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.revision) || !jobs.every(validJob)))) {
            failed(t('queueLoadFailed')); return
          }
          var previous = tasks.live.members
          var members = new Map(jobs.map(j => [j.id, j.status]))
          if (members.size !== jobs.length || jobs.some(j => !j.id || !j.status)) {
            failed(t('queueLoadFailed')); return
          }
          // Only a new, still-empty transfer is known not to have changed files.
          // Refresh on completion (including partial/canceled), eviction or restart.
          var changed = previous && (Array.from(previous.keys()).some(id => !members.has(id)) || jobs.some(j =>
            previous.get(j.id) !== j.status && (!r.revision || j.status !== 'running' || j.items.some(it => it.status === 'done'))))
          tasks.live.members = members
          tasks.live.snapshot = r.revision ? { revision: r.revision, jobs } : null
          patch(function (prev) { return reconcileJobs(prev, jobs) })
          if (changed) loadHistory('auto')
          var running = jobs.some(function (j) { return j.status === 'running' })
          tasks.after('jobs', running ? 1200 : 15000, loadJobs)
        }, failed)
      }
      function submittedJob(id, payload, previousId) {
        // 仅在此面板内存里保留原链接、短期引用和选择；不回传解析详情。
        patch(function (prev) {
          var payloads = new Map(prev.retryPayloads)
          if (previousId) payloads.delete(previousId)
          payloads.set(id, payload)
          if (payloads.size > 50) payloads.delete(payloads.keys().next().value)
          return { retryPayloads: payloads, activity: prev.activity === s.activity ? 'queue' : prev.activity }
        })
        tasks.live.members ??= new Map()
        tasks.live.snapshot = null
        loadJobs()
      }
      function runJobAction(id, action) {
        var retry = action === 'retry'
        if (retry && !canRetryJob(s.jobs.find(function (j) { return j.id === id }))) return
        var body = retry ? s.retryPayloads.get(id) : { id: id }
        var key = 'job:' + id
        if (!body || tasks.busy(key) || (s.jobActions.get(id) || {}).busy) return
        var pending = { busy: action }
        function update(next) {
          patch(function (prev) {
            if (next !== pending && prev.jobActions.get(id) !== pending) return null
            var actions = new Map(prev.jobActions)
            actions.set(id, next)
            return { jobActions: actions }
          })
        }
        function failed(message) {
          var reason = retry ? t('retryFailed') : t('cancelFailed')
          update({ error: message ? reason + '：' + message : reason })
          if (!retry) loadJobs()
        }
        update(pending)
        var route = !retry ? '/cancel' : body.action === 'fetch' ? '/recover' : '/download'
        tasks.run(key, post(route, body), function (r) {
          if (!r || !r.ok || (retry && (!r.job || !r.job.id))) { failed(r && r.message); return }
          if (retry) {
            update({ note: t('retried') })
            submittedJob(r.job.id, body, id)
          } else {
            // /cancel 仅确认已发出中止请求，实际终态以 /jobs 为准。
            loadJobs()
          }
        }, failed)
      }
      function toggleJob(id) {
        patch(function (prev) { return { jobExpand: Object.assign({}, prev.jobExpand, { [id]: !prev.jobExpand[id] }) } })
      }
      return { state: s, patch, loadJobs, submittedJob, runJobAction, toggleJob, watchHistory }
    }

    // 保存目录的两个入口共用写锁、配置合并和目录刷新；登录只需通知重新读取配置。
    function settingsState() {
      return {
        status: null, statusErr: '', settings: null, settingsLoadErr: '', settingsErr: '', settingsSaved: '', settingsSaving: '',
        dirDraft: '', proxyDraft: '', cookieFileDraft: '', browserDraft: '', cookieDraft: '', cookieSaving: false,
        loginErr: '', loginNote: '', loginSaving: '', qr: null, qrState: 'idle', qrMsg: '',
        saveDirEditing: false, saveDirDraft: '', saveDirSaving: false, saveDirErr: '', saveDirSaved: false, saveDirPicking: false,
      }
    }
    // 即使旧版宿主返回了完整地址，面板也只保留端点，绝不将它回填为待提交的代理。
    function proxyEndpoint(value) {
      if (!value) return ''
      try {
        var url = new URL(value)
        return url.host && /^(?:https?|socks[45]h?):$/.test(url.protocol) ? url.protocol + '//' + url.host : ''
      } catch { return '' }
    }
    function privateError(message, fallback) {
      // 网络或校验错误可能包含用户输入，仅透传本地生成的宿主鉴权提示。
      return message === t('loginRequired') || message === t('ownerRequired') ? message : t(fallback)
    }
    function remainingCookie(prev, submitted) {
      return prev.cookieDraft === submitted.cookieDraft ? '' : prev.cookieDraft
    }
    function mergeSettings(prev, settings, savedKey, submitted) {
      var changes = { settings: { ...settings, proxy: proxyEndpoint(settings.proxy) }, settingsLoadErr: '' }
      var fields = { downloadDir: 'dirDraft', cookiesFile: 'cookieFileDraft', cookiesFromBrowser: 'browserDraft' }
      for (var key in fields) {
        var draft = fields[key]
        // 只回填未改动的字段。保存时的快照与现在不同，说明用户又输入了内容。
        var baseline = key === savedKey ? submitted[draft] : (prev.settings && prev.settings[key]) || ''
        if (prev[draft] === baseline) changes[draft] = settings[key] || ''
        else if (key === savedKey) changes.settingsSaved = ''
      }
      return changes
    }
    function createSettingsController(domain, reloadDirectory) {
      var { state: s, patch, tasks } = domain
      var settingsBusy = Boolean(s.settingsSaving || s.saveDirPicking || s.saveDirSaving || s.cookieSaving || s.loginSaving)
      var changed = {
        proxy: Boolean(s.proxyDraft.trim()),
        cookiesFile: s.cookieFileDraft.trim() !== (s.settings?.cookiesFile || ''),
        cookiesFromBrowser: s.browserDraft !== (s.settings?.cookiesFromBrowser || ''),
      }
      function writing() { return settingsBusy || tasks.busy('write') || tasks.busy('login') }
      function loadState() {
        patch({ statusErr: '' })
        tasks.run('state', getJson('/state'), function (r) {
          if (r && r.ok) {
            var status = r.proxy ? { ...r, proxy: { ...r.proxy, url: proxyEndpoint(r.proxy.url) } } : r
            patch({ status, statusErr: '' })
          } else patch({ statusErr: (r && r.message) || t('stateLoadFailed') })
        }, function (message) { patch({ statusErr: message }) })
      }
      function applySettings(settings, savedKey) {
        tasks.cancel('settings')
        patch(function (prev) { return mergeSettings(prev, settings, savedKey, s) })
      }
      function loadSettings(savedKey) {
        patch({ settingsLoadErr: '' })
        tasks.run('settings', getJson('/settings'), function (r) {
          if (r && r.ok && r.settings) applySettings(r.settings, savedKey)
          else patch({ settingsLoadErr: (r && r.message) || t('settingsLoadFailed') })
        }, function (message) { patch({ settingsLoadErr: message }) })
      }
      function resetView() {
        tasks.cancel('qr')
        patch({ qr: null, qrState: 'idle', settingsErr: '', settingsSaved: '', loginErr: '', loginNote: '',
          proxyDraft: '', cookieDraft: '', saveDirEditing: false, saveDirErr: '', saveDirSaved: false })
      }
      function closeSaveDirEditor() {
        patch({ saveDirEditing: false, saveDirDraft: '', saveDirErr: '', saveDirPicking: false })
      }
      function pickSaveDir() {
        if (writing()) return
        tasks.cancel('saved')
        patch({ saveDirPicking: true, saveDirErr: '', saveDirSaved: false, saveDirEditing: false })
        function manual(message) {
          patch(function (prev) {
            var dir = (prev.settings && prev.settings.downloadDir) || (prev.status && prev.status.downloadDir) || ''
            return { saveDirEditing: true, saveDirDraft: dir, saveDirErr: message, saveDirPicking: false }
          })
        }
        tasks.run('write', post('/folder-picker', {}), function (r) {
          if (r && r.ok && r.path) persistDirectory(r.path)
          else if (r && r.ok && r.canceled) patch({ saveDirPicking: false })
          else manual((r && r.message) || t('pickerUnavailable'))
        }, function (message) { manual(t('pickerUnavailable') + '：' + message) })
      }
      function persistDirectory(value) {
        var dir = String(value || '').trim()
        if (!dir) { patch({ saveDirPicking: false, saveDirEditing: true, saveDirErr: t('saveDirRequired') }); return }
        persist('downloadDir', { downloadDir: dir }, true)
      }
      function saveHistoryDir() {
        if (!writing()) persistDirectory(s.saveDirDraft)
      }
      function saveSetting(key, patchObj) {
        if (!writing()) persist(key, patchObj, false)
      }
      function applyProxy() {
        if (changed.proxy) saveSetting('proxy', { proxy: s.proxyDraft.trim() })
      }
      function clearProxy() { saveSetting('proxy', { proxy: '' }) }
      function applyCookieFile() {
        if (changed.cookiesFile) saveSetting('cookiesFile', { cookiesFile: s.cookieFileDraft.trim() })
      }
      function clearImportedCookies() {
        if (s.settings?.hasImportedCookies) saveSetting('cookiesFile', { cookiesFile: '' })
      }
      function applyBrowser() {
        if (changed.cookiesFromBrowser) saveSetting('cookiesFromBrowser', { browser: s.browserDraft })
      }
      function persist(key, data, inline) {
        var changesSource = key === 'cookiesFile' || key === 'cookiesFromBrowser'
        if (changesSource) {
          tasks.cancel('qr')
          patch({ qr: null, qrState: 'idle', qrMsg: '', loginErr: '', loginNote: '' })
        }
        patch(inline ? { saveDirSaving: true, saveDirPicking: false, saveDirErr: '', saveDirSaved: false }
          : { settingsSaving: key, settingsErr: '', settingsSaved: '' })
        function failed(message) {
          if (key === 'proxy') message = privateError(message, 'proxyFailed')
          patch(inline ? { saveDirSaving: false, saveDirEditing: true, saveDirDraft: data.downloadDir, saveDirErr: message }
            : { settingsSaving: '', settingsSaved: '', settingsErr: message })
        }
        var request = key === 'cookiesFromBrowser' ? post('/login/browser', data) : post('/settings', data)
        tasks.run('write', request, function (r) {
          if (!r || !r.ok) { failed((r && r.message) || t('saveFailed')); return }
          if (inline) {
            patch({ saveDirSaving: false, saveDirEditing: false, saveDirErr: '', saveDirSaved: true })
            tasks.after('saved', 4000, function () { patch({ saveDirSaved: false }) })
          } else {
            patch(function (prev) {
              var result = { settingsSaving: '', settingsSaved: key, settingsErr: '' }
              if (key === 'proxy') {
                if (prev.proxyDraft === s.proxyDraft) result.proxyDraft = ''
                else result.settingsSaved = ''
              }
              if (changesSource) result.cookieDraft = remainingCookie(prev, s)
              if (key === 'cookiesFromBrowser' && prev.browserDraft !== s.browserDraft) result.settingsSaved = ''
              return result
            })
          }
          var savedKey = inline ? undefined : key
          if (r.settings) applySettings(r.settings, savedKey); else loadSettings(savedKey)
          loadState()
          if (key === 'downloadDir') reloadDirectory()
        }, function (message) { failed(t('saveFailed') + '：' + message) })
      }
      var login = createLoginController(domain, writing, function () { loadState(); loadSettings() })
      return { state: s, patch, settingsBusy, changed, loadState, loadSettings, saveSetting, applyProxy, clearProxy, applyCookieFile, clearImportedCookies, applyBrowser,
        pickSaveDir, saveHistoryDir, closeSaveDirEditor, resetView, ...login }
    }

    function createLoginController({ state: s, patch, tasks }, writing, refresh) {
      function complete(note, qrState) {
        patch(function (prev) {
          return { cookieSaving: false, cookieDraft: remainingCookie(prev, s), loginSaving: '', loginErr: '', loginNote: note,
            qr: null, qrState, qrMsg: '' }
        })
        refresh()
      }
      function startQr() {
        if (writing()) return
        patch({ qr: null, qrState: 'starting', qrMsg: '', loginErr: '', loginNote: '' })
        function stop(state, message) { patch({ qr: null, qrState: state, qrMsg: message }) }
        tasks.run('qr', post('/qr/start', {}), function (r) {
          if (!r || !r.ok || !r.key) { stop('error', (r && r.message) || t('qrFailed')); return }
          patch({ qr: r, qrState: 'waiting', qrMsg: '' })
          var expires = Date.now() + 180000
          var failures = 0
          function next() { tasks.after('qr', 2000, poll) }
          function poll() {
            if (Date.now() >= expires) { stop('expired', t('qrExpired')); return }
            tasks.run('qr', post('/qr/poll', { key: r.key }), function (result) {
              if (!result || !result.ok || result.state === 'unknown') { stop('error', (result && result.message) || t('qrFailed')); return }
              failures = 0
              if (result.state === 'ok') complete(t('qrOk'), 'ok')
              else if (result.state === 'expired') stop('expired', t('qrExpired'))
              else {
                if (result.state === 'scanned') patch({ qrState: 'scanned' })
                next()
              }
            }, function () {
              if (++failures >= 3) stop('error', t('qrFailed')); else next()
            })
          }
          next()
        }, function (message) { stop('error', t('qrFailed') + '：' + message) })
      }
      function logoutBili() {
        if (writing()) return
        tasks.cancel('qr')
        patch({ loginSaving: 'logout', loginErr: '', loginNote: '', qr: null, qrState: 'idle' })
        tasks.run('login', post('/logout', {}), function (r) {
          if (r && r.ok) complete('', 'idle')
          else patch({ loginSaving: '', loginErr: (r && r.message) || t('loginFailed') })
        }, function (message) { patch({ loginSaving: '', loginErr: t('loginFailed') + '：' + message }) })
      }
      function saveBiliCookie() {
        if (writing()) return
        var raw = String(s.cookieDraft || '').trim()
        if (!raw) { patch({ loginErr: t('cookieEmpty'), loginNote: '' }); return }
        tasks.cancel('qr')
        patch({ cookieSaving: true, loginErr: '', loginNote: '', qr: null, qrState: 'idle' })
        tasks.run('login', post('/login', { cookie: raw }), function (r) {
          if (r && r.ok && r.login && r.login.login) complete(t('loginSuccess'), 'idle')
          else patch({ cookieSaving: false, loginErr: privateError(r && r.message, 'cookieInvalid'), loginNote: '' })
        }, function () { patch({ cookieSaving: false, loginErr: t('loginFailed') }) })
      }
      return { startQr, logoutBili, saveBiliCookie }
    }

    // 解析和提交提示跟随当前选择。提交成功后仅把短期引用和精确选流交给队列。
    function sourceState() {
      return {
        url: '', parsedUrl: '', phase: 'idle', parseErr: '', info: null,
        pick: initialPick(null), qualitiesExpanded: false, imagesExpanded: false,
        submitBusy: false, submitErr: '', submitNote: '', queueErr: '',
      }
    }
    function initialPick(info) {
      var assets = (info && info.assets) || {}
      var videos = assets.videos || [], images = assets.images || [], audios = assets.audios || []
      var firstGroup = qualityGroups(videos)[0]
      return {
        mode: !info || videos.length ? 'video' : (info.hasAudio ? 'audio' : 'none'),
        group: firstGroup ? firstGroup.key : null, fps: 'auto', codec: 'auto',
        audioId: audios.length ? audios[0].id : '',
        extraAudio: false, audioMp3: false, coverIds: [], avatar: false,
        imageIds: !videos.length ? images.map(function (i) { return i.id }) : [],
      }
    }
    function createSourceController({ state: s, patch, tasks }, status, submittedJob) {
      function resetUrl(url) {
        tasks.cancel('probe')
        patch({ url, info: null, parsedUrl: '', phase: 'idle', parseErr: '', submitErr: '', submitNote: '' })
      }
      function focusUrl() {
        tasks.after('focus', 0, function () { document.getElementById('vlens-url')?.focus() })
      }
      function setPick(o) {
        patch(function (prev) { return { pick: Object.assign({}, prev.pick, o), submitErr: '', submitNote: '' } })
      }
      function toggleArr(field, id) {
        var cur = (s.pick[field] || []).slice()
        var i = cur.indexOf(id)
        if (i >= 0) cur.splice(i, 1); else cur.push(id)
        setPick({ [field]: cur })
      }
      function doProbe() { probeUrl(s.url) }
      function probeUrl(value) {
        var raw = String(value || '').trim()
        var url = extractUrl(raw)
        function failed(message) { patch({ phase: 'error', parseErr: message, info: null }) }
        if (!url) { failed(raw ? t('noUrlInText') : t('needUrl')); return }
        patch({ url, phase: 'parsing', parseErr: '', info: null, submitErr: '', submitNote: '', qualitiesExpanded: false, imagesExpanded: false })
        tasks.run('probe', post('/probe', { url }), function (r) {
          if (!r || !r.ok) { failed((r && r.message) || t('parseFailed')); return }
          var info = r.info || {}
          patch({ phase: 'ready', info, parsedUrl: url, pick: initialPick(info), submitErr: '', submitNote: '' })
        }, failed)
      }
      function doDownload() {
        if (s.submitBusy || tasks.busy('submit')) return
        var sel = s.info ? buildSelection(s.info, s.pick) : null
        if (!sel || !sel.hasAny) { patch({ submitErr: t('selectAtLeast') }); return }
        var notice = selectionNotice(sel, s.info.source, status)
        if (notice && notice.blocked) { patch({ submitErr: t(notice.key) }); return }
        var payload = { url: s.parsedUrl || String(s.url || '').trim(), info: { ref: s.info.ref }, pick: sel.pick }
        patch({ submitBusy: true, submitErr: '', submitNote: '', queueErr: '' })
        function finish(error) {
          patch(function (prev) {
            // 用户在响应前已换链接或素材，旧任务的消息不能贴在新选择上。
            if (prev.info !== s.info || prev.pick !== s.pick) {
              return { submitBusy: false, queueErr: error ? (s.info.title || t('untitled')) + '：' + error : '' }
            }
            return { submitBusy: false, submitErr: error, submitNote: error ? '' : t('submitted') }
          })
        }
        tasks.run('submit', post('/download', payload), function (r) {
          if (!r || !r.ok || !r.job || !r.job.id) { finish((r && r.message) || t('submitFailed')); return }
          finish('')
          submittedJob(r.job.id, payload)
          tasks.after('note', 4500, function () { patch({ submitNote: '' }) })
        }, finish)
      }
      return { state: s, patch, resetUrl, focusUrl, setPick, toggleArr, doProbe, probeUrl, doDownload }
    }

    function createPanelControllers(domains) {
      var files = createHistoryController(domains.files, function (id, payload) { queue.submittedJob(id, payload) },
        function (url, parse) {
          source.resetUrl(url)
          if (parse) {
            source.probeUrl(url)
            files.showRecovery(null)
            if (typeof document !== 'undefined') document.getElementById('vlens-url')?.scrollIntoView({ block: 'center' })
          } else source.focusUrl()
        }, function () { domains.queue.patch({ activity: 'history' }) })
      var settings = createSettingsController(domains.settings, files.reloadDirectory)
      var queue = createQueueController(domains.queue, files.loadHistory)
      var source = createSourceController(domains.source, settings.state.status, queue.submittedJob)
      function load() {
        settings.loadState(); settings.loadSettings(); queue.loadJobs(); files.loadHistory()
      }
      return { files, settings, queue, source, load }
    }

    function Panel(props) {
      var [view, setView] = useState('main')
      var { files, settings, queue, source, load } = createPanelControllers({
        files: useDomain(historyState), settings: useDomain(settingsState),
        queue: useDomain(queueState), source: useDomain(sourceState),
      })
      useEffect(load, [])

      var isSettings = view === 'settings'
      var clock = !isSettings && files.state.history.length > 0 && showsHistory(queue.state, files.state)
      useEffect(function () { queue.watchHistory(clock) }, [clock])
      var viewButton = h('button', {
        type: 'button', className: 'vlens-btn vlens-view-toggle',
        'aria-label': isSettings ? t('backToDownload') : t('settings'),
        onClick: function () {
          settings.resetView()
          setView(isSettings ? 'main' : 'settings')
        },
      }, icon(isSettings ? 'arrowLeft' : 'sliders', 17), h('span', null, isSettings ? t('backToDownload') : t('settings')))
      var signature = h('span', { className: 'vlens-wordmark' }, icon('iris', 24),
        isSettings || source.state.info ? t('productName') : t('mediaTypes'))
      var body = isSettings ? renderSettings(settings, signature, viewButton)
        : renderStudio(source, settings, queue, files, signature, viewButton)
      return h('div', { className: 'vlens-root' }, h('style', null, CSS), body)
    }

    // 渲染：设置
    // ===================================================================
    function renderSettings(settings, signature, viewButton) {
      var { state: s, patch, settingsBusy, saveSetting, applyBrowser, loadState, loadSettings, startQr, logoutBili, saveBiliCookie } = settings
      var cfg = s.settings || {}
      var storageHint = cfg.needsMigration ? t('secretLegacy') : cfg.secretStorage === 'windows' ? t('secretWindows') : cfg.secretStorage === 'session' ? t('secretSession')
        : cfg.secretStorage === 'none' ? t('secretNone') : ''
      var stt = s.status || {}
      var logged = Boolean(stt.login && stt.login.login)
      var loginTxt = t('loginLoading')
      if (s.statusErr) loginTxt = t('stateLoadFailed')
      else if (s.status) loginTxt = logged ? t('loggedIn', { name: (stt.login && stt.login.uname) || '' }) : t('loggedOut')
      var proxyTxt = s.statusErr ? t('stateLoadFailed') : t('statusLoading')
      var proxyTone = 'idle'
      var proxy = stt.proxy || {}
      var endpoint = cfg.proxy || (proxy.source === 'system' ? proxy.url : '')
      if (endpoint) {
        if (!s.statusErr && endpoint === proxy.url) {
          proxyTxt = proxy.alive ? t('proxyOnline') : t('proxyOffline')
          proxyTone = proxy.alive ? 'success' : 'warn'
        }
        proxyTxt = (cfg.proxy ? '' : t('proxySystem') + ' · ') + endpoint + ' · ' + proxyTxt
      } else if (!s.statusErr && s.status) proxyTxt = t('proxyNone')
      if (cfg.proxyProtected) proxyTxt += ' · ' + t('proxyProtected')
      var errField = ''
      if (s.settingsErr) {
        if (/保存目录|downloadDir|save folder/i.test(s.settingsErr)) errField = 'downloadDir'
        else if (/代理|proxy/i.test(s.settingsErr)) errField = 'proxy'
        else if (/Cookie 文件|cookie file/i.test(s.settingsErr)) errField = 'cookiesFile'
        else if (/浏览器|browser/i.test(s.settingsErr)) errField = 'cookiesFromBrowser'
      }
      function saveBtn(key, onClick, idleLabel, busyLabel) {
        var busy = s.settingsSaving === key
        return h('button', {
          type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: settingsBusy || settings.changed[key] === false, onClick: onClick,
        }, busy
          ? h('span', { className: 'vlens-inline-loading' }, h('span', { className: 'vlens-spinner' }), h('span', null, busyLabel || t('saving')))
          : idleLabel || t('save'))
      }
      function savedMark(key) {
        return s.settingsSaved === key ? h('span', { className: 'vlens-setting-saved', role: 'status' }, icon('check', 12), h('span', null, t('saved'))) : null
      }
      function savedMarkLoose(key) {
        var m = savedMark(key)
        return m
      }
      var brOptions = [['', t('browserNone')], ['chrome', 'Chrome'], ['edge', 'Edge'], ['firefox', 'Firefox'], ['brave', 'Brave']]
      var brKnown = brOptions.some(function (o) { return o[0] === s.browserDraft })
      if (!brKnown && s.browserDraft) brOptions = brOptions.concat([[s.browserDraft, s.browserDraft]])
      var qrBusy = s.qrState === 'starting'
      var qrActive = s.qrState === 'waiting' || s.qrState === 'scanned'
      var qrBtnLabel = qrActive ? t('qrRegenerate') : (s.qrState === 'expired' || s.qrState === 'error' ? t('qrRegenerate') : t('qrStart'))
      var loginNote = s.loginNote || (s.qrState === 'ok' ? t('qrOk') : '')
      var cardSave = h('section', { className: 'vlens-card vlens-settings-card' },
        h('h2', { className: 'vlens-settings-card-title' }, t('sectionSaveNetwork')),
        h('div', { className: 'vlens-setting-row' },
          h('label', { className: 'vlens-setting-label', htmlFor: 'vlens-dir' }, t('saveDir')),
          h('div', { className: 'vlens-setting-control' },
            h('div', { className: 'vlens-setting-line' },
              h('input', { id: 'vlens-dir', className: 'vlens-input', value: s.dirDraft, spellCheck: false, autoComplete: 'off', 'aria-invalid': errField === 'downloadDir' ? 'true' : 'false', 'aria-describedby': 'vlens-dir-hint', onChange: function (e) { patch({ dirDraft: e.target.value, settingsSaved: '' }) } }),
              saveBtn('downloadDir', function () { saveSetting('downloadDir', { downloadDir: String(s.dirDraft || '').trim() }) }),
            ),
            h('p', { className: 'vlens-setting-hint', id: 'vlens-dir-hint' }, t('saveDirHint')),
            savedMarkLoose('downloadDir'),
          ),
        ),
        h('div', { className: 'vlens-setting-row' },
          h('label', { className: 'vlens-setting-label', htmlFor: 'vlens-proxy' }, t('proxy')),
          h('div', { className: 'vlens-setting-control' },
            h('div', { className: 'vlens-setting-line' },
              h('input', { id: 'vlens-proxy', type: 'password', className: 'vlens-input', value: s.proxyDraft, placeholder: 'http://127.0.0.1:7897', spellCheck: false, autoComplete: 'off', 'aria-invalid': errField === 'proxy' ? 'true' : 'false', 'aria-describedby': 'vlens-proxy-hint', onChange: function (e) { patch({ proxyDraft: e.target.value, settingsSaved: '' }) } }),
              saveBtn('proxy', settings.applyProxy, t('apply'), t('applying')),
            ),
            h('div', { className: 'vlens-hint-inline', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              h('span', { className: 'vlens-dot is-' + proxyTone, 'aria-hidden': 'true' }),
              h('span', { role: 'status', style: { overflowWrap: 'anywhere' } }, proxyTxt),
              cfg.proxy || cfg.proxyProtected ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-quiet', disabled: settingsBusy, onClick: settings.clearProxy }, t('clearProxy')) : null,
            ),
            h('p', { className: 'vlens-setting-hint', id: 'vlens-proxy-hint' }, t('proxyHint')),
            savedMarkLoose('proxy'),
          ),
        ),
      )
      var qrBox = null
      if (s.qrState !== 'idle' && s.qrState !== 'ok') {
        var qrStatus = ''
        if (s.qrState === 'starting') qrStatus = t('qrStarting')
        else if (s.qrState === 'waiting') qrStatus = t('qrWaiting')
        else if (s.qrState === 'scanned') qrStatus = t('qrScanned')
        else if (s.qrState === 'expired') qrStatus = t('qrExpired')
        else if (s.qrState === 'error') qrStatus = s.qrMsg || t('qrFailed')
        var showImg = s.qr && s.qr.svg && (s.qrState === 'waiting' || s.qrState === 'scanned')
        qrBox = h('div', { className: 'vlens-qr-box' },
          showImg ? h('img', { className: 'vlens-qr-img', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s.qr.svg), alt: t('qrAlt') }) : null,
          h('div', { className: 'vlens-qr-info' },
            h('div', { className: 'vlens-hint-inline', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
              s.qrState === 'starting' ? h('span', { className: 'vlens-spinner' }) : null,
              h('span', null, qrStatus),
            ),
            showImg ? h('p', { className: 'vlens-setting-hint', style: { margin: 0 } }, t('qrHint')) : null,
            (s.qrState === 'expired' || s.qrState === 'error') ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: settingsBusy, onClick: startQr }, icon('refresh', 13), h('span', null, t('qrRegenerate'))) : null,
          ),
        )
      }
      var loginCard = h('section', { className: 'vlens-card vlens-settings-card' },
        h('h2', { className: 'vlens-settings-card-title' }, t('sectionCookies')),
        h('p', { className: 'vlens-setting-hint', id: 'vlens-source-hint' }, t('cookieSourceHint')),
        cfg.hasImportedCookies ? h('div', { className: 'vlens-login-row' },
          h('span', { className: 'vlens-hint-inline', role: 'status' }, t('importedCookies')),
          h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-quiet', disabled: settingsBusy, onClick: settings.clearImportedCookies }, t('clearImported')),
        ) : null,
        h('div', { className: 'vlens-setting-row' },
          h('label', { className: 'vlens-setting-label', htmlFor: 'vlens-cookiefile' }, t('cookieFile')),
          h('div', { className: 'vlens-setting-control' },
            h('div', { className: 'vlens-setting-line' },
              h('input', { id: 'vlens-cookiefile', className: 'vlens-input', value: s.cookieFileDraft, placeholder: t('cookieFilePlaceholder'), spellCheck: false, autoComplete: 'off', 'aria-invalid': errField === 'cookiesFile' ? 'true' : 'false', 'aria-describedby': 'vlens-cookiefile-hint vlens-source-hint', onChange: function (e) { patch({ cookieFileDraft: e.target.value, settingsSaved: '' }) } }),
              saveBtn('cookiesFile', settings.applyCookieFile),
            ),
            h('p', { className: 'vlens-setting-hint', id: 'vlens-cookiefile-hint' }, t('cookieFileHint')),
            savedMarkLoose('cookiesFile'),
          ),
        ),
        h('div', { className: 'vlens-setting-row' },
          h('label', { className: 'vlens-setting-label', htmlFor: 'vlens-browser' }, t('browserCookie')),
          h('div', { className: 'vlens-setting-control' },
            h('div', { className: 'vlens-setting-line' },
              h('select', { id: 'vlens-browser', className: 'vlens-select', style: { flex: 1, height: 34 }, value: s.browserDraft, 'aria-describedby': 'vlens-browser-hint vlens-source-hint', onChange: function (e) { patch({ browserDraft: e.target.value, settingsSaved: '' }) } },
                brOptions.map(function (o, i) { return h('option', { key: 'br' + i, value: o[0] }, o[1]) })),
              saveBtn('cookiesFromBrowser', applyBrowser, t('apply'), t('applying')),
            ),
            h('p', { className: 'vlens-setting-hint', id: 'vlens-browser-hint' }, t('browserCookieHint')),
            savedMarkLoose('cookiesFromBrowser'),
          ),
        ),
        h('div', { className: 'vlens-setting-row' },
          h('div', { className: 'vlens-setting-label' }, t('sectionLogin')),
          h('div', { className: 'vlens-setting-control' },
            h('div', { className: 'vlens-login-row' },
              h('span', { className: 'vlens-dot is-' + (logged ? 'success' : 'idle'), 'aria-hidden': 'true' }),
              h('span', { className: 'vlens-hint-inline' }, loginTxt),
              logged || cfg.hasSavedLogin
                ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: settingsBusy, 'aria-describedby': 'vlens-logout-hint', onClick: logoutBili }, s.loginSaving === 'logout' ? t('loggingOut') : t(logged ? 'logout' : 'forgetLogin')) : null,
              !logged ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: settingsBusy || qrBusy, onClick: startQr }, qrBusy ? t('qrStarting') : qrBtnLabel) : null,
            ),
            logged || cfg.hasSavedLogin ? h('p', { className: 'vlens-setting-hint', id: 'vlens-logout-hint' }, t('logoutHint')) : null,
            loginNote ? h('div', { className: 'vlens-login-note', role: 'status' }, loginNote) : null,
            s.loginErr ? h('div', { className: 'vlens-alert', role: 'alert' }, h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)), h('div', { className: 'vlens-alert-body' }, h('div', { className: 'vlens-alert-msg' }, s.loginErr))) : null,
            qrBox,
            h('div', { style: { marginTop: '10px' } },
              h('label', { className: 'vlens-field-label', htmlFor: 'vlens-cookie' }, t('pasteCookie')),
              qrActive || qrBusy ? h('p', { className: 'vlens-setting-hint' }, t('qrSwitch')) : null,
              h('div', { className: 'vlens-setting-line' },
                h('input', { id: 'vlens-cookie', type: 'password', className: 'vlens-input', value: s.cookieDraft, placeholder: t('pasteCookiePlaceholder'), spellCheck: false, autoComplete: 'off', onChange: function (e) { patch({ cookieDraft: e.target.value }) } }),
                h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: settingsBusy, onClick: saveBiliCookie }, s.cookieSaving ? t('cookieSaving') : t('saveCookie')),
              ),
            ),
            h('p', { className: 'vlens-setting-hint', style: { marginTop: '6px' } }, t('engineNote')),
          ),
        ),
      )
      var engineCard = h('section', { className: 'vlens-card vlens-settings-card' },
        h('h2', { className: 'vlens-settings-card-title' }, t('sectionEngine')),
        s.statusErr
          ? h('div', { className: 'vlens-alert', role: 'alert' },
            h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)),
            h('div', { className: 'vlens-alert-body' },
              h('div', { className: 'vlens-alert-msg' }, s.statusErr),
              h('div', { className: 'vlens-alert-actions' }, h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', onClick: loadState }, t('retry'))),
            ))
          : !s.status
            ? h('div', { className: 'vlens-skel-line vlens-skel', style: { width: '60%', marginTop: '8px' } })
            : h('div', null,
              h('div', { className: 'vlens-engine-row' },
                h('span', { className: 'vlens-dot is-' + (stt.ytdlp && stt.ytdlp.ready ? 'success' : 'error'), 'aria-hidden': 'true' }),
                h('span', { className: 'vlens-engine-name' }, t('ytdlp')),
                h('span', null, stt.ytdlp && stt.ytdlp.ready ? (t('ready') + (stt.ytdlp.version ? ' · ' + stt.ytdlp.version : '')) : t('notReady')),
              ),
              h('div', { className: 'vlens-engine-row' },
                h('span', { className: 'vlens-dot is-' + (stt.ffmpeg && stt.ffmpeg.ready ? 'success' : 'error'), 'aria-hidden': 'true' }),
                h('span', { className: 'vlens-engine-name' }, t('ffmpeg')),
                h('span', null, stt.ffmpeg && stt.ffmpeg.ready ? t('ready') : t('notReady')),
                stt.ffmpeg && stt.ffmpeg.ready && stt.ffmpeg.path ? h('span', { className: 'vlens-engine-path', title: stt.ffmpeg.path }, stt.ffmpeg.path) : null,
              ),
            ),
      )
      var top = [h('div', { key: 'title' }, h('h2', { className: 'vlens-settings-title' }, t('settingsTitle')),
        h('p', { className: 'vlens-settings-desc' }, t('settingsDesc')),
        storageHint ? h('p', { className: 'vlens-settings-desc', role: 'status' }, storageHint) : null)]
      if (s.settingsErr) {
        top.push(h('div', { key: 'err', className: 'vlens-alert', role: 'alert' },
          h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)),
          h('div', { className: 'vlens-alert-body' }, h('div', { className: 'vlens-alert-msg' }, s.settingsErr))))
      }
      if (s.settingsLoadErr) {
        top.push(h('div', { key: 'lerr', className: 'vlens-alert', role: 'alert' },
          h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)),
          h('div', { className: 'vlens-alert-body' },
            h('div', { className: 'vlens-alert-title' }, t('settingsLoadFailed')),
            h('div', { className: 'vlens-alert-msg' }, s.settingsLoadErr),
            h('div', { className: 'vlens-alert-actions' }, h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', onClick: function () { loadSettings() } }, t('retry'))))))
      }
      top.push(h('section', { key: 'review', className: 'vlens-card vlens-settings-card' },
        h('h2', { className: 'vlens-settings-card-title' }, t('reviewTitle')),
        h('p', { className: 'vlens-setting-hint' }, t('reviewHint'))))
      if (!s.settings && !s.settingsLoadErr) {
        top.push(h('div', { key: 'skel', className: 'vlens-card' },
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '38%', height: '14px' } }),
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '34px', marginTop: '14px' } }),
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '34px', marginTop: '10px' } })))
      } else if (s.settings) {
        top.push(cardSave, loginCard, engineCard)
      }
      return h('div', { key: 'settings', className: 'vlens-body' },
        h('div', { className: 'vlens-settings-wrap' }, h('header', { className: 'vlens-settings-head' }, signature, viewButton), top),
      )
    }

    // ===================================================================
    // 渲染：主视图组件
    // ===================================================================
    function emptyFrame(kind) {
      return h('div', { className: 'vlens-empty' },
        h('svg', { className: 'vlens-arch', width: 108, height: 58, viewBox: '0 0 108 58', fill: 'none', stroke: 'currentColor',
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
          h('path', { d: 'M7 50h94M22 54h63M18 50V35c30-3 46-13 67-30v45M26 50V34m53 16V10', opacity: .63 }),
          h('path', { d: 'M18 35c30-3 46-13 67-30v45H18Z', stroke: 'none', fill: 'currentColor', opacity: .07 }),
          h('circle', { cx: 39, cy: 16, r: 8, fill: 'currentColor', opacity: .35 }),
          h('path', { strokeWidth: 1.6, d: kind === 'queue' ? 'M59 25v15m-6-6 6 6 6-6m-15 9h18' : 'M49 42V30h8l3 3h9v9z' })),
        h('p', { className: 'vlens-empty-title' }, kind === 'queue' ? t('queueEmptyTitle') : t('historyEmptyTitle')),
        h('p', { className: 'vlens-empty-desc' }, kind === 'queue' ? t('queueEmptyDesc') : t('historyEmptyDesc')))
    }

    function renderParseError(source) {
      var { state: s, doProbe } = source
      var msg = String(s.parseErr || t('parseFailed'))
      var long = msg.length > 80 || msg.indexOf('\n') >= 0
      return h('div', { className: 'vlens-alert', role: 'alert', style: { marginTop: '12px' } },
        h('span', { className: 'vlens-alert-icon' }, icon('alert', 16)),
        h('div', { className: 'vlens-alert-body' },
          h('p', { className: 'vlens-alert-title' }, t('parseFailed')),
          h('p', { className: 'vlens-alert-msg' }, long ? msg.split('\n')[0].slice(0, 80) + '…' : msg),
          long ? h('details', { className: 'vlens-alert-details' },
            h('summary', null, t('showDetails')),
            h('pre', null, msg)) : null,
          h('div', { className: 'vlens-alert-actions' },
            h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', onClick: doProbe }, icon('refresh', 13), h('span', null, t('retry'))),
          ),
        ),
      )
    }

    function renderParsing() {
      return h('div', { 'aria-busy': 'true' },
        h('div', { className: 'vlens-card vlens-skeleton-card' },
          h('div', { className: 'vlens-skel vlens-skel-cover' }),
          h('div', { className: 'vlens-skel-lines' },
            h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '70%' } }),
            h('div', { className: 'vlens-skel vlens-skel-line mid' }),
            h('div', { className: 'vlens-skel vlens-skel-line short' }),
          ),
        ),
        h('p', { className: 'vlens-hint' }, t('parsingTitle') + ' ' + t('parsingHint')),
      )
    }

    function renderMedia(info, assets) {
      var source = info.source || ''
      var videos = assets.videos || []
      var images = assets.images || []
      var pureAudio = !videos.length && Boolean(info.hasAudio)
      var kindLabel = images.length && !videos.length ? t('kindImages') : (pureAudio ? t('kindAudio') : (videos.length ? t('kindVideo') : ''))
      var author = assets.author || (info.up && info.up.name) || ''
      return h('article', { className: 'vlens-media' },
        assets.cover
          ? h(CoverPreview, { key: assets.cover, src: imgUrl(assets.cover) })
          : h('div', { className: 'vlens-frame' }, h('span', { className: 'vlens-cover-fallback', 'aria-hidden': 'true' }, icon(pureAudio ? 'music' : 'video', 26))),
        h('div', { className: 'vlens-media-body' },
          h('div', { className: 'vlens-media-meta' },
            h('span', { className: 'vlens-badge vlens-badge-brand' }, sourceLabel(source)),
            kindLabel ? h('span', null, kindLabel) : null,
            info.duration ? h('span', null, fmtDur(info.duration)) : null,
          ),
          h('h2', { className: 'vlens-media-title', title: info.title || '', 'aria-live': 'polite' }, info.title || t('untitled')),
          author ? h('p', { className: 'vlens-note-line' }, author) : null,
        ),
      )
    }

    function renderPicker(source, info, sel) {
      var { state: s, patch, setPick, toggleArr } = source
      var blocks = []
      var videos = sel.videos, audios = sel.audios, covers = sel.covers, images = sel.images
      var avatar = info.assets && info.assets.avatar ? info.assets.avatar : ''

      // 下载方式（沿用上一版本的权重：第一块先决定下载内容；默认视频模式再选画质）。
      if (sel.modes.length > 1) {
        var modeHint = ''
        if (sel.mode === 'audio') modeHint = t('modeAudioHint')
        else if (sel.mode === 'none') modeHint = t('modeNoneHint')
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'mode' },
          h('span', { className: 'vlens-sr' }, t('downloadMode')),
          h('div', { className: 'vlens-seg', role: 'radiogroup', 'aria-label': t('downloadMode') },
            sel.modes.map(function (m) {
              return h('label', { key: m, className: 'vlens-seg-item' + (sel.mode === m ? ' is-on' : '') },
                h('input', {
                  type: 'radio', className: 'vlens-seg-radio', name: 'vlens-mode', value: m,
                  checked: sel.mode === m, onChange: function () { setPick({ mode: m }) },
                }),
                h('span', { className: 'vlens-seg-btn' }, icon(m === 'video' ? 'video' : m === 'audio' ? 'music' : 'image', 16), m === 'video' ? t('modeVideo') : (m === 'audio' ? t('modeAudio') : t('modeNone'))),
              )
            })),
          modeHint ? h('p', { className: 'vlens-hint' }, modeHint) : null,
        ))
      } else if (sel.pureAudio) {
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'mode' },
          h('div', { className: 'vlens-block-head' }, h('span', { className: 'vlens-block-title' }, t('downloadMode'))),
          h('p', { className: 'vlens-hint', style: { marginTop: 0 } }, t('pureAudioHint')),
        ))
      }

      // 画质：主卡按分辨率/档位分组；帧率与编码放在「高级选项」，默认自动（推荐）。
      if (sel.mode === 'video' && sel.groups && sel.groups.length) {
        var groups = sel.groups
        var shownG = visibleQualities(groups, sel.selectedGroup, s.qualitiesExpanded)
        var showAllQ = shownG.length === groups.length
        var chooseGroup = function (g) {
          var fp = s.pick.fps || 'auto'
          var cp = s.pick.codec || 'auto'
          var pool = g.variants || []
          if (fp !== 'auto') {
            var pf = pool.filter(function (v) { return String(Number(v.fps) || 0) === String(Number(fp)) })
            if (pf.length) pool = pf; else fp = 'auto'
          }
          var cvals = codecValues(pool)
          if (cp !== 'auto' && cvals.indexOf(cp) < 0) cp = 'auto'
          setPick({ group: g.key, fps: fp, codec: cp })
        }
        var changeFps = function (value) {
          var g = sel.selectedGroup
          var cp = s.pick.codec || 'auto'
          var pool = g ? (g.variants || []) : []
          if (value !== 'auto') {
            var pf = pool.filter(function (v) { return String(Number(v.fps) || 0) === String(Number(value)) })
            if (pf.length) pool = pf
          }
          var cvals = codecValues(pool)
          if (cp !== 'auto' && cvals.indexOf(cp) < 0) cp = 'auto'
          setPick({ fps: value, codec: cp })
        }
        var changeCodec = function (value) {
          var g = sel.selectedGroup
          var fp = s.pick.fps || 'auto'
          var pool = g ? (g.variants || []) : []
          if (value !== 'auto') {
            var pc = pool.filter(function (v) { return String(v.codec || '') === value })
            if (pc.length) pool = pc
          }
          var fvals = fpsValues(pool)
          if (fp !== 'auto' && fvals.indexOf(Number(fp)) < 0) fp = 'auto'
          setPick({ codec: value, fps: fp })
        }
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'video' },
          h('div', { className: 'vlens-block-head' },
            h('div', { className: 'vlens-block-titlewrap' },
              h('span', { className: 'vlens-block-title' }, t('quality'), h('span', { className: 'vlens-count' }, t('qualityCount', { n: groups.length }))),
            ),
            groups.length > 6 ? h('button', {
              type: 'button', className: 'vlens-inline-link', 'aria-expanded': showAllQ ? 'true' : 'false',
              onClick: function () { patch({ qualitiesExpanded: !s.qualitiesExpanded }) },
            }, showAllQ ? t('lessQualities') : t('moreQualities', { n: groups.length - shownG.length })) : null,
          ),
          h('div', { className: 'vlens-qgrid', role: 'radiogroup', 'aria-label': t('quality') },
            shownG.map(function (g) {
              var on = Boolean(sel.selectedGroup && String(sel.selectedGroup.key) === String(g.key))
              var gv = on ? sel.selectedVariant : pickVariant(g.variants, s.pick.fps, s.pick.codec)
              var fullLabel = g.label || gv.groupLabel || gv.label || (gv.height ? gv.height + 'P' : t('videoLabel'))
              var labelParts = String(fullLabel).split(' ')
              var resText = labelParts[0]
              var restText = labelParts.slice(1).join(' ')
              var metaParts = []
              if (Number(gv.fps) > 0) metaParts.push(gv.fps + 'fps')
              if (gv.codec) metaParts.push(gv.codec)
              return h('label', { key: 'g-' + String(g.key), className: 'vlens-qcard' + (on ? ' is-on' : '') },
                h('input', { type: 'radio', className: 'vlens-radio', name: 'vlens-quality', checked: on, onChange: function () { chooseGroup(g) } }),
                h('span', { className: 'vlens-qrow' },
                  h('span', { className: 'vlens-qname' },
                    h('span', { className: 'vlens-qres' }, resText),
                    restText ? h('span', { className: 'vlens-qlabel' }, restText) : null,
                  ),
                  h('span', { className: 'vlens-qcheck', 'aria-hidden': 'true' }, icon('check', 11)),
                ),
                h('span', { className: 'vlens-qmeta' },
                  metaParts.length ? h('span', { className: 'vlens-qcodec' }, metaParts.join(' · ')) : null,
                  (g === groups[0] && groups.length > 1) ? h('span', { className: 'vlens-chip-tag' }, t('recommended')) : null,
                  g.variants.some(function (x) { return x.vip }) ? h('span', { className: 'vlens-chip-tag' }, t('vip')) : null,
                ),
                gv.size > 0 ? h('span', { className: 'vlens-estimate', title: t('streamSize', { size: fmtSize(gv.size) }),
                  'aria-label': t('streamSize', { size: fmtSize(gv.size) }) }, '≈ ' + fmtSize(gv.size)) : null,
              )
            })),
          (function () {
            var fpsOpts = sel.fpsOptions || []
            var codecOpts = sel.codecOptions || []
            if (!fpsOpts.length && !codecOpts.length) return null
            var curFps = s.pick.fps || 'auto'
            var curCodec = s.pick.codec || 'auto'
            if (curFps !== 'auto' && fpsOpts.indexOf(Number(curFps)) < 0) curFps = 'auto'
            if (curCodec !== 'auto' && codecOpts.indexOf(curCodec) < 0) curCodec = 'auto'
            var fpsControl = fpsOpts.length
              ? h('select', { id: 'vlens-fps', className: 'vlens-select', value: curFps, onChange: function (e) { changeFps(e.target.value) } },
                  h('option', { value: 'auto' }, t('autoRecommended')),
                  fpsOpts.map(function (f, i) { return h('option', { key: 'fps' + i, value: String(f) }, f + ' fps') }),
                )
              : h('select', { id: 'vlens-fps', className: 'vlens-select', disabled: true }, h('option', { value: 'auto' }, t('fpsUnavailable')))
            var codecControl = codecOpts.length
              ? h('select', { id: 'vlens-codec', className: 'vlens-select', value: curCodec, onChange: function (e) { changeCodec(e.target.value) } },
                  h('option', { value: 'auto' }, t('autoRecommended')),
                  codecOpts.map(function (c, i) { return h('option', { key: 'codec' + i, value: c }, c) }),
                )
              : h('select', { id: 'vlens-codec', className: 'vlens-select', disabled: true }, h('option', { value: 'auto' }, t('codecUnavailable')))
            return h('details', { className: 'vlens-adv' },
              h('summary', null, t('advancedOptions'), ' · ', t('advancedOptionsHint')),
              h('div', { className: 'vlens-adv-grid' },
                h('label', { className: 'vlens-adv-field', htmlFor: 'vlens-fps' }, t('fpsLabel'), fpsControl),
                h('label', { className: 'vlens-adv-field', htmlFor: 'vlens-codec' }, t('codecLabel'), codecControl),
              ),
            )
          })(),
        ))
      }

      // 音轨
      if (audios.length && (sel.mode === 'video' || sel.mode === 'audio')) {
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'audio' },
          h('div', { className: 'vlens-block-head' },
            h('span', { className: 'vlens-block-title' }, t('audioTrack')),
            h('span', { className: 'vlens-hint-inline' }, sel.mode === 'audio' ? t('audioTrackHintAudio') : t('audioTrackHintVideo')),
          ),
          h('div', { className: 'vlens-audio-row' },
            h('label', { className: 'vlens-sr', htmlFor: 'vlens-audio' }, t('audioTrack')),
            h('select', { id: 'vlens-audio', className: 'vlens-select', value: s.pick.audioId || '', onChange: function (e) { setPick({ audioId: e.target.value }) } },
              audios.map(function (a, i) { return h('option', { key: 'a' + i, value: a.id }, a.label || ((a.kbps || 0) + 'K')) })),
            sel.mode === 'video' ? h('label', { className: 'vlens-check' },
              h('input', { type: 'checkbox', checked: Boolean(s.pick.extraAudio), onChange: function (e) { var on = e.target.checked; setPick(on ? { extraAudio: true } : { extraAudio: false, audioMp3: false }) } }),
              h('span', null, t('extraAudio')),
            ) : null,
            sel.mode === 'video' && s.pick.extraAudio ? h('label', { className: 'vlens-check' },
              h('input', { type: 'checkbox', checked: Boolean(s.pick.audioMp3), onChange: function (e) { setPick({ audioMp3: e.target.checked }) } }),
              h('span', null, t('toMp3')),
            ) : null,
          ),
        ))
      }

      // 图文图片
      if (images.length) {
        var imgSel = new Set(s.pick.imageIds || [])
        var imgCount = 0
        for (var ii = 0; ii < images.length; ii++) if (imgSel.has(images[ii].id)) imgCount += 1
        var showAllI = s.imagesExpanded || images.length <= 12
        var shownI = showAllI ? images : images.slice(0, 12)
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'images' },
          h('div', { className: 'vlens-block-head' },
            h('span', { className: 'vlens-block-title' }, t('images'), h('span', { className: 'vlens-count' }, t('imagesSelected', { n: imgCount, total: images.length }))),
            h('div', { className: 'vlens-inline-actions' },
              h('button', { type: 'button', className: 'vlens-inline-link', onClick: function () { setPick({ imageIds: images.map(function (i) { return i.id }) }) } }, t('selectAll')),
              h('button', { type: 'button', className: 'vlens-inline-link', onClick: function () { setPick({ imageIds: [] }) } }, t('clearAll')),
            ),
          ),
          h('div', { className: 'vlens-thumbs' },
            shownI.map(function (im, i) {
              var on = imgSel.has(im.id)
              return h('label', { key: 'im' + i + '-' + im.id, className: 'vlens-thumb' + (on ? ' is-on' : ''), title: im.label || '' },
                h('input', { type: 'checkbox', checked: on, onChange: function () { toggleArr('imageIds', im.id) }, 'aria-label': t('selectImage', { n: i + 1 }) }),
                h(SafeImg, { src: imgUrl(im.url), alt: t('imageAlt', { n: i + 1 }), className: 'vlens-thumb-img', fallbackClass: 'vlens-thumb-fallback' }),
                h('span', { className: 'vlens-thumb-idx' }, '#' + (i + 1)),
                on ? h('span', { className: 'vlens-thumb-check' }, icon('check', 12)) : null,
              )
            })),
          images.length > 12 ? h('div', { className: 'vlens-thumb-more' },
            h('button', { type: 'button', className: 'vlens-inline-link', 'aria-expanded': s.imagesExpanded ? 'true' : 'false', onClick: function () { patch({ imagesExpanded: !s.imagesExpanded }) } },
              s.imagesExpanded ? t('collapseImages') : t('showAllImages', { n: images.length }))) : null,
        ))
      }

      // 附加素材
      if (covers.length || avatar) {
        blocks.push(h('div', { className: 'vlens-picker-block', key: 'attach' },
          h('div', { className: 'vlens-block-head' }, h('span', { className: 'vlens-block-title' }, t('attachments'))),
          covers.length ? h('div', { className: 'vlens-subblock' },
            h('div', { className: 'vlens-subblock-title' }, t('covers')),
            h('div', { className: 'vlens-cover-opts' },
              covers.map(function (c, i) {
                var on = (s.pick.coverIds || []).indexOf(c.id) >= 0
                return h('label', { key: 'cv' + i + '-' + c.id, className: 'vlens-cover-opt' + (on ? ' is-on' : ''), title: c.label || '' },
                  h('input', { type: 'checkbox', checked: on, onChange: function () { toggleArr('coverIds', c.id) }, 'aria-label': t('covers') + ' ' + (c.label || c.id) }),
                  h(SafeImg, { src: imgUrl(c.url), alt: c.label || t('covers'), className: 'vlens-cover-thumb', fallbackClass: 'vlens-cover-thumb-fallback', iconSize: 14 }),
                  h('span', null, c.label || c.id),
                  on ? icon('check', 14) : null,
                )
              })),
          ) : null,
          avatar ? h('label', { className: 'vlens-check vlens-avatar-check' },
            h('input', { type: 'checkbox', checked: Boolean(s.pick.avatar), onChange: function (e) { setPick({ avatar: e.target.checked }) } }),
            h(SafeImg, { src: imgUrl(avatar), alt: t('avatarAlt'), className: 'vlens-avatar-img', fallbackClass: 'vlens-avatar-fallback', iconSize: 13 }),
            h('span', null, t('avatar')),
          ) : null,
        ))
      }

      var stepTitle = t('stepPick')
      if (sel.pureAudio || (sel.mode === 'audio' && sel.hasVideo)) stepTitle = t('stepPickAudio')
      else if (!videos.length && images.length) stepTitle = t('stepPickImages')
      else if (sel.mode === 'none' && sel.hasVideo) stepTitle = t('stepPickExtras')
      return h('section', { className: 'vlens-picker', 'aria-label': stepTitle }, blocks)
    }

    function renderActionBar(source, sel, status, queue) {
      var { state: s, doDownload } = source
      var noteEl = null
      var notice = selectionNotice(sel, s.info.source, status)
      var variant = sel.selectedVariant
      var audio = sel.audios.find(function (a) { return a.id === sel.pick.audioId })
      var details = sel.summary.slice()
      if (audio && sel.mode === 'video') details.push(audio.label || t('audioTrack'))
      else if (variant && variant.merge && !notice) details.push(t('tracks'))
      if (s.submitErr) noteEl = h('p', { className: 'vlens-action-note is-error', role: 'alert' }, s.submitErr)
      else if (s.submitNote) noteEl = h('div', { className: 'vlens-action-note is-ok', role: 'status' }, s.submitNote, ' · ',
        h('button', { type: 'button', className: 'vlens-inline-link', onClick: function () {
          queue.patch({ activity: 'queue' }); document.getElementById('vlens-queue-tab')?.focus()
        } }, t('jumpQueue')))
      var summary = sel.hasAny
        ? h('span', { className: 'vlens-action-summary', 'aria-live': 'polite' }, h('strong', null, t('selectedPrefix') + ' · '), details.join(' · '))
        : h('span', { className: 'vlens-action-summary' }, t('nothingSelected'))
      var btn = h('button', {
        type: 'button', className: 'vlens-btn vlens-btn-primary', disabled: s.submitBusy || !sel.hasAny || Boolean(notice && notice.blocked), onClick: doDownload,
      },
        s.submitBusy ? h('span', { className: 'vlens-inline-loading' }, h('span', { className: 'vlens-spinner' }), h('span', null, t('submitting'))) : icon('download', 15),
        s.submitBusy ? null : h('span', null, t('download')),
      )
      return h('div', { className: 'vlens-actionbar' },
        h('div', { className: 'vlens-action-info' }, summary,
          notice ? h('p', { className: 'vlens-action-note is-warn', role: 'status' }, t(notice.key)) : null, noteEl),
        h('div', { className: 'vlens-action-buttons' }, btn),
      )
    }

    function renderJob(queue, files, j) {
      var { state: s, toggleJob, runJobAction } = queue
      var stt = jobStats(j)
      var items = stt.items
      var isRunning = j.status === 'running'
      var canceled = j.status === 'canceled'
      var expanded = Boolean(s.jobExpand && s.jobExpand[j.id])
      var action = s.jobActions.get(j.id) || {}
      var cancelling = action.busy === 'cancel'
      var retrying = action.busy === 'retry'
      var hasItemErr = stt.error > 0 || j.partial === true
      var tone = j.status === 'error' ? 'error' : (j.status === 'canceled' ? 'idle' : (isRunning ? 'running' : (hasItemErr ? 'warn' : 'success')))
      var statusLabel = j.status === 'error' ? t('jobError') : (j.status === 'canceled' ? t('jobCanceled') : (isRunning ? t('jobRunning') : (hasItemErr ? t('jobDonePartial') : t('jobDone'))))
      var statusIcon = isRunning ? h('span', { className: 'vlens-spinner' }) : (j.status === 'error' ? icon('alert', 13) : (j.status === 'canceled' ? icon('x', 13) : (hasItemErr ? icon('alert', 13) : icon('check', 13))))
      var title = j.title || t('untitled')
      var pctText = ''
      if (isRunning) {
        pctText = (stt.pct !== null ? stt.pct + '%' : t('itemWorking'))
        if (stt.bytes > 0) pctText += ' · ' + t('received', { size: fmtSize(stt.bytes) })
        if (stt.total > 1) pctText += ' · ' + t('itemsProgress', { done: stt.done + stt.error, total: stt.total })
        if (stt.working > 0 && items.some(function (it) { return it.status === 'muxing' })) pctText += ' · ' + t('itemMerging')
      } else if (!canceled && stt.total > 3) {
        pctText = t('itemsProgress', { done: stt.done + stt.error, total: stt.total })
        if (stt.error > 0) pctText += ' · ' + t('itemsFailed', { n: stt.error })
      }
      var bar = null
      if (isRunning) {
        var barProps = {
          className: 'vlens-bar' + (stt.indeterminate ? ' is-indeterminate' : ''), role: 'progressbar',
          'aria-label': t('progressLabel', { title: title }), 'aria-valuemin': 0, 'aria-valuemax': 100,
        }
        if (stt.pct !== null) barProps['aria-valuenow'] = stt.pct
        else barProps['aria-valuetext'] = t('jobRunning')
        bar = h('div', barProps, h('div', { className: 'vlens-bar-fill', style: stt.pct !== null && !stt.indeterminate ? { width: stt.pct + '%' } : undefined }))
      }
      var showAllItems = items.length <= 3 || expanded
      var itemRows = !canceled && showAllItems ? items.map(function (it, idx) {
        var open = files.state.openActions.get(it.file) || {}
        var ic = it.status === 'done' ? icon('check', 11) : (it.status === 'error' ? icon('alert', 11) : (it.status === 'muxing' ? h('span', { className: 'vlens-spinner' }) : h('span', { className: 'vlens-spinner' })))
        var txt = it.status === 'done' ? '' : (it.status === 'error' ? t('itemError') : (it.status === 'muxing' ? t('itemMerging') : t('itemWorking')))
        return h('div', { className: 'vlens-job-item' + (it.status === 'error' ? ' is-error' : ''), key: 'it' + idx },
          ic,
          h('span', { className: 'vlens-job-item-label', title: it.label || '' }, (it.label || it.kind || '…') + (txt ? ' · ' + txt : '')),
          it.note ? h('span', { className: 'vlens-job-item-note' }, it.note) : null,
          it.status === 'done' && it.file ? h('button', { type: 'button', className: 'vlens-inline-link',
            disabled: open.busy, onClick: function () { files.openFile(it.file) } }, t('open')) : null,
          open.error ? h('span', { className: 'vlens-row-error', role: 'alert' }, open.error) : null,
          it.status === 'error' && it.error && !(j.status === 'error' && items.length === 1) ? h('span', { className: 'vlens-job-item-error', title: it.error }, it.error) : null,
        )
      }) : []
      var itemsToggle = !canceled && items.length > 3
        ? h('div', { className: 'vlens-job-actions' },
          h('button', { type: 'button', className: 'vlens-inline-link', 'aria-expanded': expanded ? 'true' : 'false', onClick: function () { toggleJob(j.id) } },
            expanded ? t('hideItems') : t('showItems', { n: items.length }))) : null
      var errText = canceled ? '' : (j.error || '')
      if (!canceled && j.status === 'error' && !errText) {
        for (var ei = 0; ei < items.length; ei++) if (items[ei].error) { errText = items[ei].error; break }
      }
      var firstItemErr = ''
      if (!canceled && j.status !== 'error' && stt.error > 0) {
        for (var fi = 0; fi < items.length; fi++) if (items[fi].error) { firstItemErr = items[fi].error; break }
      }
      var retryable = s.retryPayloads.has(j.id) && canRetryJob(j)
      var actions = []
      if (retryable) {
        var retryLabel = s.retryPayloads.get(j.id)?.action === 'fetch' ? 'recoverFile' : 'retryJob'
        actions.push(h('button', { key: 'retry', type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: retrying, onClick: function () { runJobAction(j.id, 'retry') } }, icon('refresh', 13), h('span', null, retrying ? t('retrying') : t(retryLabel))))
      }
      return h('article', { className: 'vlens-job', key: j.id },
        h('div', { className: 'vlens-job-top' },
          h('span', { className: 'vlens-job-title', title: title }, title),
          h('span', { className: 'vlens-status is-' + tone, 'aria-live': 'polite' }, statusIcon, h('span', null, statusLabel)),
          isRunning ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-quiet vlens-btn-sm', disabled: cancelling, onClick: function () { runJobAction(j.id, 'cancel') } }, cancelling ? t('canceling') : t('cancel')) : null,
        ),
        bar,
        pctText ? h('div', { className: 'vlens-job-meta' }, h('span', null, pctText)) : null,
        itemRows.length ? h('div', { className: 'vlens-job-items' + (items.length > 3 ? ' is-scroll' : '') }, itemRows) : null,
        errText ? h('div', { className: 'vlens-job-error', title: errText }, errText) : null,
        firstItemErr ? h('div', { className: 'vlens-job-error', title: firstItemErr }, t('itemsFailed', { n: stt.error }) + '：' + firstItemErr) : null,
        itemsToggle,
        action.error ? h('div', { className: 'vlens-job-error', role: 'alert' }, action.error) : null,
        action.note ? h('div', { className: 'vlens-action-note is-ok', role: 'status' }, action.note) : null,
        actions.length ? h('div', { className: 'vlens-job-actions' }, actions) : null,
      )
    }

    // Only progress can replace jobs without replacing the action maps. The
    // handlers for a card read that row, its actions, the view and file state.
    var JobCard = React.memo && React.memo(({ queue, files, job }) => renderJob(queue, files, job), (a, b) => {
      var prev = a.queue.state, next = b.queue.state
      return a.job === b.job && a.locale === b.locale && a.files.state === b.files.state &&
        prev.activity === next.activity && prev.jobActions === next.jobActions &&
        prev.jobExpand === next.jobExpand && prev.retryPayloads === next.retryPayloads
    })
    function renderQueue(queue, files, queueErr) {
      var { state: s, loadJobs } = queue
      var jobs = (s.jobs || []).slice().sort(function (a, b) {
        var ra = a.status === 'running' ? 1 : 0, rb = b.status === 'running' ? 1 : 0
        if (ra !== rb) return rb - ra
        return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0)
      })
      var body
      if (!s.jobsLoaded && !s.jobsErr) {
        body = h('div', null,
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '44px', marginBottom: '8px' } }),
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '44px' } }))
      } else if (s.jobsErr && jobs.length === 0) {
        body = h('div', { className: 'vlens-alert', role: 'alert' },
          h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)),
          h('div', { className: 'vlens-alert-body' },
            h('div', { className: 'vlens-alert-title' }, t('queueLoadFailed')),
            h('div', { className: 'vlens-alert-msg' }, s.jobsErr),
            h('div', { className: 'vlens-alert-actions' }, h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', onClick: loadJobs }, t('retry')))))
      } else if (jobs.length === 0) {
        body = emptyFrame('queue')
      } else {
        var locale = t('jobDone')
        body = h('div', { className: 'vlens-queue-list' }, jobs.map(job => JobCard
          ? h(JobCard, { key: job.id, job, queue, files, locale }) : renderJob(queue, files, job)))
      }
      return h('section', { 'aria-labelledby': 'vlens-queue-tab' },
        queueErr ? h('div', { className: 'vlens-inline-error', role: 'alert' }, icon('alert', 13), h('span', null, queueErr)) : null,
        s.jobsErr && jobs.length > 0 ? h('div', { className: 'vlens-inline-error', role: 'alert' }, icon('alert', 13), h('span', null, s.jobsErr)) : null,
        body,
      )
    }

    function renderTitleSearch(draft, patch, item) {
      // Never seed a query automatically or use a path or the local inference input.
      var name = item?.name || ''
      // Strip only download suffixes. Brackets and tags like #4K can be part of the title.
      var title = /[\\/:=;?&%]/.test(name) ? '' : name.replace(/\.[a-z0-9]{1,8}$/i, '').trim()
        .replace(/\s*[\[【](?:\d{15,25}|[a-f0-9]{24}|(?:BV[\da-z]{10}|av\d+)(?:_P\d+)?|[\w-]{11})[\]】](?:\s*\[[^\]]+\]|\s+(?:\d{3,4}p\d*|[248]k|\d+fps|hdr|avc|hevc|av1|h\.?26[45]|\d+kbps))*(?: \((?:[1-8]|[a-f0-9]{8})\))?(?:\.(?:video|audio))?$/i, '')
        .replace(/\s+\[(?:\d{3,4}p\d*|[248]k|原画|高清|超清)(?:\s[^\]]*)?\]$/i, '').trim()
      var text = draft.search || '', query = text.trim()
      var valid = /^[\p{L}\p{M}\p{N} #＃_，。！？：；、·…—（）()【】\[\]《》“”‘’「」『』,.!'~+\-]{1,255}$/u.test(query) &&
        /[\p{L}\p{N}]/u.test(query) && !/\b(?:cookie|bearer|authorization|sessdata|sessionid|token)\b/i.test(query)
      function link(label, base) {
        return h('a', { className: 'vlens-btn vlens-btn-sm', target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer',
          href: base + encodeURIComponent(query) }, t(label))
      }
      return h('details', null, h('summary', null, t('titleSearch')),
        h('p', null, t('searchHint')),
        title ? h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: draft.busy,
          onClick: function () { patch({ recovery: { ...draft, search: title } }) } }, t('useTitle')) : null,
        h('input', { className: 'vlens-input', 'aria-label': t('titleKeywords'), placeholder: t('titleKeywords'), value: text,
          maxLength: 255, autoComplete: 'off', spellCheck: false, disabled: draft.busy,
          onChange: function (e) { patch({ recovery: { ...draft, search: e.target.value } }) } }),
        !query ? null : !valid ? h('p', { role: 'alert' }, t('invalidKeywords')) : h('div', { className: 'vlens-recovery-actions' },
          link('searchDouyin', 'https://www.douyin.com/search/'), link('searchBili', 'https://search.bilibili.com/all?keyword=')))
    }

    function renderRecovery(files, item) {
      var { state: s, showRecovery, recover, useSource, copySource, patch } = files
      var draft = s.recovery
      var key = item ? historyKey(item) : 'legacy-input'
      if (draft.key !== key) return null
      var manual = !item || (!item.recordId && !item.legacyUrl)
      var url = manual ? draft.url : item.recordId ? item.sourceUrl : item.legacyUrl
      var legacy = !item || !item.recordId
      function button(label, click, disabled) {
        return h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: !!(draft.busy || disabled), onClick: click }, t(label))
      }
      function input(label) {
        return h('input', { className: 'vlens-input', 'aria-label': t(label), placeholder: t(label), autoComplete: 'off',
          spellCheck: false, value: draft.value, disabled: draft.busy, onChange: function (e) {
            patch({ recovery: { key, mode: draft.mode, value: e.target.value } })
          } })
      }
      var relink = draft.mode === 'relink'
      return h('div', { className: 'vlens-recovery', 'aria-busy': !!draft.busy },
        h('span', null, t(!legacy ? 'savedOrigin' : url ? 'candidateHint' : 'manualHint')),
        manual ? input('legacyName') : null,
        url ? h('span', { className: 'vlens-recovery-url' }, url) : null,
        url ? h('div', { className: 'vlens-recovery-actions' },
          button('copyOrigin', function () { copySource(url) }),
          button('fillOrigin', function () { useSource(url) })) : null,
        draft.copy ? h('span', { role: 'status' }, draft.copy) : null,
        item?.missing && !legacy ? h('span', null, relink ? t('linkPath') : t('recoverHint'), ' · ', s.historyDir) : null,
        relink ? input('linkPath') : null,
        h('div', { className: 'vlens-recovery-actions' },
          manual && !url ? button('makeCandidate', function () { recover('legacy') }, !draft.value.trim()) : null,
          legacy && url ? button('probeCandidate', function () { useSource(url, true) }) : null,
          relink ? button('checkFile', function () { recover('relink') }, !draft.value.trim()) : null,
          !legacy && !draft.mode && item.missing && url ? button('recoverFile', function () { recover('fetch') }) : null,
          !legacy && !draft.mode && item.missing ? button('linkFile', function () { showRecovery(key, 'relink') }) : null,
          button('cancel', function () { showRecovery(relink ? key : null) }),
          draft.busy ? h('span', { className: 'vlens-spinner' }) : null),
        draft.error ? h('span', { role: 'alert', className: 'vlens-history-save-error' }, draft.error) : null,
        legacy ? renderTitleSearch(draft, patch, item) : null)
    }

    function showRemovalDialog(node) { if (node && !node.open) node.showModal() }
    function renderRemoval(files) {
      var draft = files.state.removal
      if (!draft) return null
      var { item, busy, error, review } = draft
      function close(e) {
        if (busy) { e.preventDefault(); return }
        e.currentTarget.closest('dialog').close()
        files.patch({ removal: null })
      }
      return h('dialog', { className: 'vlens-remove-dialog', ref: showRemovalDialog, onCancel: close,
        'aria-labelledby': 'vlens-remove-title', 'aria-describedby': 'vlens-remove-path', 'aria-busy': !!busy },
        h('h2', { id: 'vlens-remove-title' }, t('removeTitle')),
        h('p', { id: 'vlens-remove-path', className: 'vlens-remove-path' }, item.path || item.rel || item.name),
        h('div', { role: 'group', 'aria-labelledby': 'vlens-remove-title' }, removalChoices(item).map(function (choice) {
          return h('label', { key: choice.target, className: 'vlens-remove-choice' },
            h('input', { type: 'checkbox', name: 'vlens-remove', value: choice.target, checked: !!draft[choice.target],
              disabled: !!(busy || review || choice.reason), 'aria-label': t(choice.label), 'aria-describedby': 'vlens-impact-' + choice.target,
              onChange: function (e) { files.patch({ removal: { ...draft, error: '', [choice.target]: e.target.checked } }) } }),
            h('span', null, t(choice.label), h('small', { id: 'vlens-impact-' + choice.target }, t(choice.reason || choice.target + 'Impact'))))
        })),
        error ? h('p', { role: 'alert', className: 'vlens-history-save-error' }, error) : null,
        review ? h('p', null, t('checkRemoval')) : null,
        h('div', { className: 'vlens-file-actions' },
          h('button', { type: 'button', className: 'vlens-btn', disabled: busy, onClick: close }, t('cancel')),
          h('button', { type: 'button', className: 'vlens-btn', disabled: !!busy || !!review || (!draft.file && !draft.records),
            onClick: function (e) { files.confirmRemoval(e.currentTarget.closest('dialog')) } },
          busy ? h('span', { className: 'vlens-spinner' }) : null, t('confirmRemove'))))
    }

    function renderHistory(files) {
      var { state: s, patch, loadHistory, openFile } = files
      var local = s.historyView === 'local'
      var retained = s.historyView === 'retained'
      var items = filterHistory(s.history.filter(f => local ? !f.missing : retained ? f.hidden : !f.hidden && !f.unrecorded), s.historyFilter)
      var shown = items.slice(0, s.historyShown || 60)
      var remaining = items.length - shown.length
      var groups = historyGroups(shown)
      var loading = s.historyLoading && !s.historyLoaded
      function viewButton(view, label) {
        return h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', 'aria-pressed': s.historyView === view || retained && view === 'downloads',
          disabled: !!s.recovery.busy, onClick: function () { files.changeHistoryView(view) } }, t(label))
      }
      function toggle(item) {
        var key = item ? historyKey(item) : 'legacy-input'
        var expanded = s.recovery.key === key
        return h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-quiet vlens-origin-toggle',
          'aria-expanded': expanded, disabled: !!s.recovery.busy, 'aria-label': item ? t('restore') + ' · ' + item.name : t('findOrigin'),
          onClick: function () { files.showRecovery(expanded ? null : key, undefined, item?.name) } }, t(item ? 'restore' : 'findOrigin'))
      }
      var filter = s.history.length || s.historyFilter ? h('div', { className: 'vlens-input-wrap vlens-search' },
        h('span', { className: 'vlens-input-icon' }, icon('search', 16)),
        h('input', { type: 'text', id: 'vlens-filter', className: 'vlens-input', autoComplete: 'off',
          'aria-label': t('findFile'), placeholder: t('findFile'), value: s.historyFilter,
          onChange: function (e) { patch({ historyFilter: e.target.value, historyShown: 60 }) },
          onKeyDown: function (e) { if (e.key === 'Escape') patch({ historyFilter: '' }) } }),
        s.historyFilter ? h('button', { type: 'button', className: 'vlens-input-clear', 'aria-label': t('clearFilter'),
          onClick: function () { patch({ historyFilter: '' }); document.getElementById('vlens-filter')?.focus() } }, icon('x', 15)) : null) : null
      var body
      if (loading) {
        body = h('div', null,
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '38px', marginBottom: '6px' } }),
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '38px', marginBottom: '6px' } }),
          h('div', { className: 'vlens-skel vlens-skel-line', style: { width: '100%', height: '38px' } }))
      } else if (s.historyErr && items.length === 0) {
        body = h('div', { className: 'vlens-alert', role: 'alert' },
          h('span', { className: 'vlens-alert-icon' }, icon('alert', 15)),
          h('div', { className: 'vlens-alert-body' },
            h('div', { className: 'vlens-alert-title' }, t('historyLoadFailed')),
            h('div', { className: 'vlens-alert-msg' }, s.historyErr),
            h('div', { className: 'vlens-alert-actions' }, h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', onClick: loadHistory }, t('retry')))))
      } else if (items.length === 0) {
        body = s.historyFilter || !local
          ? h('div', { className: 'vlens-empty', role: 'status' }, t(s.historyFilter ? 'noResults' : 'noRecords')) : emptyFrame('history')
      } else {
        var groupsEl = groups.map(function (g) {
          return h('div', { key: g.key },
            h('div', { className: 'vlens-history-group' }, g.label),
            g.items.map(function (f) {
              var kind = fileKind(f.name)
              var ic = kind === 'video' ? 'video' : (kind === 'audio' ? 'music' : (kind === 'image' ? 'image' : 'file'))
              var metaParts = []
              var d = dirOf(f.rel)
              if (d) metaParts.push(d)
              var sz = fmtSize(f.size)
              if (sz) metaParts.push(sz)
              var tm = fmtHistoryTime(f.mtime)
              if (tm) metaParts.push(tm)
              var open = s.openActions.get(f.path) || {}
              return h('div', { key: historyKey(f) },
                h('div', { className: 'vlens-file-row' },
                  h('span', { className: 'vlens-file-icon is-' + kind, 'aria-hidden': 'true' }, icon(ic, 19)),
                  h('div', { className: 'vlens-file-main' },
                    h('span', { className: 'vlens-file-name', title: f.path }, f.name || f.rel || ''),
                    f.missing ? h('span', { className: 'vlens-missing' }, t('missingFile')) : null,
                    h('span', { className: 'vlens-file-meta', title: f.path }, metaParts.join(' · ')),
                  ),
                  h('div', { className: 'vlens-file-actions', role: 'group', 'aria-label': f.name },
                    !local ? null : h('button', { type: 'button', className: 'vlens-btn vlens-btn-quiet vlens-locate', title: t('open'),
                      'aria-label': t('open') + ' · ' + f.name, disabled: open.busy, onClick: function () { openFile(f.path) } },
                      open.busy ? h('span', { className: 'vlens-spinner' }) : icon('folder', 17), h('span', null, t('open'))),
                    h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-quiet', 'aria-haspopup': 'dialog',
                      disabled: !!s.recovery.busy, onClick: function () { patch({ removal: { item: f }, recoveryNote: '' }) } }, t('removeMenu')),
                    local ? null : toggle(f)),
                ),
                local && open.error ? h('div', { className: 'vlens-row-error', role: 'alert' }, open.error) : null,
                f.warning ? h('div', { className: 'vlens-missing' }, f.warning) : null,
                local ? null : renderRecovery(files, f),
              )
            }),
          )
        })
        body = h('div', null,
          h('div', { className: 'vlens-history-list' }, groupsEl),
          remaining > 0 ? h('div', { className: 'vlens-history-more' },
            h('button', {
              type: 'button', className: 'vlens-inline-link',
              onClick: function () { patch({ historyShown: (s.historyShown || 60) + 60 }) },
            }, t('showMoreHistory', { n: remaining }))) : null)
      }
      return h('section', { 'aria-labelledby': 'vlens-history-tab' },
        h('div', { className: 'vlens-history-views', role: 'group', 'aria-label': t('history') },
          viewButton('local', 'localDownloads'), viewButton('downloads', 'downloadRecords')),
        renderRemoval(files),
        !local && (s.hasRetained || retained) ? h('button', { type:'button', className:'vlens-inline-link', disabled:!!s.recovery.busy,
          onClick:function () { files.changeHistoryView(retained ? 'downloads' : 'retained') } }, t(retained ? 'backToRecords' : 'retained')) : null,
        retained ? h('p', null, t('retainedHint')) : null, filter,
        s.historyWarning ? h('div', { className: 'vlens-missing', role: 'alert' }, s.historyWarning) : null,
        local ? null : toggle(null), local ? null : renderRecovery(files, null),
        s.recoveryNote ? h('div', { role: 'status' }, s.recoveryNote) : null,
        s.historyErr && items.length > 0 ? h('div', { className: 'vlens-inline-error', role: 'alert' }, icon('alert', 13), h('span', null, s.historyErr)) : null,
        body, s.historyMore && !remaining ? h('button', { type: 'button', className: 'vlens-inline-link',
          disabled: s.historyLoading, onClick: function () { loadHistory(true) } }, t('olderEntries')) : null)
    }

    function renderDestination(settings, info) {
      var { state: s, patch, settingsBusy, pickSaveDir, saveHistoryDir, closeSaveDirEditor } = settings
      var saveDir = (s.settings && s.settings.downloadDir) || (s.status && s.status.downloadDir) || ''
      var saveDirBar = null
      if (saveDir || s.settings || s.settingsLoadErr) {
        if (s.saveDirEditing) {
          saveDirBar = h('div', { className: 'vlens-history-save' },
            h('div', { className: 'vlens-history-save-edit' },
              h('label', { className: 'vlens-sr', htmlFor: 'vlens-history-dir' }, t('saveDir')),
              h('div', { className: 'vlens-history-save-line' },
                h('input', {
                  id: 'vlens-history-dir', className: 'vlens-input', value: s.saveDirDraft, placeholder: t('saveDirPlaceholder'),
                  spellCheck: false, autoComplete: 'off', autoFocus: true, disabled: s.saveDirSaving,
                  'aria-invalid': s.saveDirErr ? 'true' : 'false', 'aria-describedby': 'vlens-history-save-hint',
                  onChange: function (e) { patch({ saveDirDraft: e.target.value, saveDirErr: '' }) },
                  onKeyDown: function (e) {
                    if (e.key === 'Enter' && !s.saveDirSaving) { e.preventDefault(); saveHistoryDir() }
                    else if (e.key === 'Escape' && !s.saveDirSaving) closeSaveDirEditor()
                  },
                }),
                h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-primary', disabled: settingsBusy, onClick: function () { saveHistoryDir() } }, s.saveDirSaving ? t('saving') : t('save')),
                h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm', disabled: s.saveDirSaving, onClick: closeSaveDirEditor }, t('cancel')),
              ),
              h('p', { className: 'vlens-history-save-hint', id: 'vlens-history-save-hint' }, t('saveDirHint')),
              s.saveDirErr ? h('p', { className: 'vlens-history-save-error', role: 'alert' }, s.saveDirErr) : null,
            ),
          )
        } else {
          saveDirBar = h('div', { className: 'vlens-history-save' },
            h('div', { className: 'vlens-history-save-row' },
              h('span', { className: 'vlens-history-save-icon', title: t('folderShared') }, icon('folder', 17), t('saveDir')),
              h('span', { className: 'vlens-history-save-text', title: saveDir + ' · ' + t('folderShared') }, saveDir || t('saveDirNotSet')),
              s.saveDirSaved ? h('span', { className: 'vlens-history-save-ok', role: 'status' }, icon('check', 12), h('span', null, t('saved'))) : null,
              h('button', { type: 'button', className: 'vlens-btn vlens-btn-sm vlens-btn-quiet', 'aria-label': t('changeSaveDirLabel'), title: t('changeSaveDirLabel'), disabled: settingsBusy, onClick: pickSaveDir }, s.saveDirPicking ? h('span', { className: 'vlens-spinner' }) : null, h('span', null, s.saveDirPicking ? t('pickingFolder') : t('changeSaveDir'))),
              !info ? h('span', { className: 'vlens-sub' }, t('subtitle')) : null,
            ),
          )
        }
      }
      return saveDirBar
    }

    function showsHistory(s, files) {
      return s.activity ? s.activity === 'history' : !!(files.removal || files.historyView === 'downloads' || files.recoveryNote || files.recovery.key || (!s.jobs.length && !s.jobsErr && (files.history.length || files.historyWarning)))
    }
    // A hidden job's byte count doesn't change file rows. Keep source and
    // settings in the comparison: restore actions can start a new preview.
    var HistoryPane = React.memo && React.memo(({ files }) => renderHistory(files), (a, b) =>
      a.files.state === b.files.state && a.source === b.source && a.status === b.status &&
      a.activity === b.activity && a.minute === b.minute && a.locale === b.locale)
    function renderActivity(queue, files, queueErr, source, settings) {
      var { state: s, patch, loadJobs } = queue
      var running = s.jobs.filter(function (j) { return j.status === 'running' }).length
      var history = showsHistory(s, files.state)
      function switcher(key, glyph, label, n, selected) {
        return h('button', { type: 'button', id: 'vlens-' + key + '-tab', className: 'vlens-switch', 'aria-pressed': selected,
          onClick: function () { patch({ activity: key }) } }, icon(glyph, 17), label,
          n > 0 ? h('span', { className: 'vlens-number' + (key === 'queue' && running ? ' is-live' : ''),
            title: key === 'history' ? t('historyCount', {n:n}) : running ? t('queueRunningCount', {n:n}) : undefined }, n) : null)
      }
      return h('aside', { className: 'vlens-side vlens-card', 'aria-label': t('activity') },
        h('div', { className: 'vlens-panel-head', role: 'group', 'aria-label': t('activity') },
          switcher('queue', 'queue', t('downloadQueue'), running || s.jobs.length, !history),
          switcher('history', 'folder', t('history'), files.state.history.length, history),
          h('button', { type: 'button', className: 'vlens-btn vlens-btn-quiet vlens-reload', title: t('refresh'),
            disabled: history && files.state.historyLoading, onClick: history ? files.loadHistory : loadJobs, 'aria-label': t('refresh') },
            history && files.state.historyLoading ? h('span', { className: 'vlens-spinner' }) : icon('refresh', 16))),
        !history ? renderQueue(queue, files, queueErr) : HistoryPane
          ? h(HistoryPane, { files, source:source.state, status:settings.state.status, activity:s.activity,
            minute:Math.floor(Date.now() / 60000), locale:t('history') }) : renderHistory(files))
    }

    // ===================================================================
    // 组装
    // ===================================================================
    function renderStudio(source, settings, queue, files, signature, viewButton) {
      var { state: s, resetUrl, doProbe, focusUrl } = source
      var info = s.info
      var assets = info ? (info.assets || {}) : {}
      var sel = info ? buildSelection(info, s.pick) : null
      var infoSection = null
      if (s.phase === 'error') infoSection = renderParseError(source)
      else if (s.phase === 'parsing') infoSection = renderParsing()
      else if (info) infoSection = h('div', { className: 'vlens-sheet vlens-card' }, renderMedia(info, assets), renderPicker(source, info, sel))

      var urlSection = h('header', { className: 'vlens-hero' + (info ? ' is-compact' : ''), 'aria-label': t('stepParse') },
        signature, viewButton,
        h('div', { className: 'vlens-intro' }, h('h1', { className: 'vlens-title' }, t('productName'))),
        h('label', { className: 'vlens-sr', htmlFor: 'vlens-url' }, t('urlLabel')),
        h('div', { className: 'vlens-inline' },
          h('div', { className: 'vlens-input-wrap' },
            h('span', { className: 'vlens-input-icon' }, icon('link', 16)),
            h('input', {
              id: 'vlens-url', className: 'vlens-input vlens-url-input', type: 'text', inputMode: 'url', autoComplete: 'off', spellCheck: false,
              'aria-describedby': 'vlens-url-hint',
              placeholder: t('urlPlaceholder'), value: s.url, disabled: s.phase === 'parsing',
              onChange: function (e) {
                if (e.target.value !== s.url) resetUrl(e.target.value)
              },
              onPaste: function (e) {
                var text = ''
                try { text = e.clipboardData ? e.clipboardData.getData('text') : '' } catch (err) { text = '' }
                var pastedUrl = extractUrl(text)
                if (pastedUrl && pastedUrl !== String(text || '').trim()) {
                  e.preventDefault()
                  resetUrl(pastedUrl)
                }
              },
              onKeyDown: function (e) {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return
                if (s.phase !== 'parsing' && String(s.url || '').trim()) { e.preventDefault(); doProbe() }
              },
            }),
            s.url && s.phase !== 'parsing' ? h('button', {
              type: 'button', className: 'vlens-input-clear', 'aria-label': t('clearUrl'), title: t('clearUrl'),
              onClick: function () {
                resetUrl('')
                focusUrl()
              },
            }, icon('x', 14)) : null,
          ),
          h('button', {
            type: 'button', className: 'vlens-btn vlens-btn-primary vlens-parse-btn',
            disabled: s.phase === 'parsing' || !String(s.url || '').trim(), onClick: doProbe,
          }, s.phase === 'parsing'
            ? h('span', { className: 'vlens-inline-loading' }, h('span', { className: 'vlens-spinner' }), h('span', null, t('parsing')))
            : h('span', { className: 'vlens-parse-text' }, t('parse'), icon('arrow', 17))),
        ),
        h('p', { className: 'vlens-sr', id: 'vlens-url-hint' }, t('urlHint')),
      )

      return h('div', { key: 'studio', className: 'vlens-body' },
        h('div', { className: 'vlens-studio' }, urlSection,
          !info ? infoSection : null, renderDestination(settings, info),
          h('div', { className: 'vlens-grid' + (info ? ' is-ready' : '') },
            info ? h('div', { className: 'vlens-main-col' }, infoSection, renderActionBar(source, sel, settings.state.status, queue)) : null,
            renderActivity(queue, files, s.queueErr, source, settings))))
    }

    // =====================================================================
    // 注册
    // =====================================================================

    function start(ctx) {
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register(
          { name: 'sidebar.panellist', id: 'vlens', order: 31, label: function () { return t('title') } },
          SidebarIcon,
        )
      })
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: 'vlens' }, Panel)
      })
    }

    function apply(ctx) {
      if (!React || !h) {
        console.error('[dsh-media-video-downloader-pro] react unavailable; plugin stays inert')
        return
      }
      try { bindLocale(ctx) } catch (error) { console.error('[dsh-media-video-downloader-pro] locale setup failed', error) }
      try { start(ctx) } catch (error) { console.error('[dsh-media-video-downloader-pro] apply failed', error) }
    }

    module.exports = { name: NS, inject: ['slots', 'locale'], apply: apply }
    return module.exports
  },
})
