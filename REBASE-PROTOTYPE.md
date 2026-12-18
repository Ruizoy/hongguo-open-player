# 换底座原型（jackotom v9.9.5 + Rui 顶栏 UI）

- 底座：jackotom/hongguo-drama v9.9.5（b5e6b04），播放链路原样未动。
- 改动仅 3 个文件：`src/App.jsx`（顶栏 8 入口、打开即沉浸刷剧、强制深色）、
  `src/components/Browse.jsx`（顶栏外部切分类）、新增 `src/rebase-prototype.css`
  （Rui 配色 #0b0d11/#ff3355、顶栏样式、隐藏下载入口）。
- 顶栏横排用 jackotom 菜单项（2026-12-18 Rui 定）：沉浸刷剧（第一位、默认首页）、
  发现短剧、热播推荐、搜索短剧、我的剧库、观看记录、红果账号、播放诊断；
  无下载管理。右侧图标区：视觉风格（深/浅切换）、检查更新（带更新红点）、软件设置。
  图标文字用 jackotom 简洁线条风格，选中态淡红底+红字；品牌「红果开源播放器」
  粗体 + 小字副标题「每一集，都值得期待」。截图 51-topbar-jackotom.png、
  52-topbar-closeup.png。
- 下载入口隐藏：侧边栏已去掉（无下载管理）、Browse 抽屉下载按钮/选集范围、
  搜索页下载按钮/清晰度/导出、播放页下载管理区、沉浸页右侧下载图标。
  代码保留未删。残留文案：详情抽屉「已下载/待下载」、剧场「已下载 0/191 集」。
- 虚拟机验证：C:\hgrebase 独立目录，打开即沉浸刷剧首页（关注/推荐/漫剧/真人剧/猜你喜欢），
  热门榜单卡片正常，点卡片分集加载成功（191 集）并进剧场；
  ByteVC2 转码在虚拟机 CPU 上长时间 0%，画面未实际播出（与现版同环境问题）。
- 截图：~/workspace/hongguo-merge/vm-shots/45-rebase-home-immersive.png、
  46-rebase-hot-drama.png、47-rebase-theater.png。
- 无边框：main.js 非 macOS frame:false + window-control IPC，顶栏拖拽区 +
  右侧最小化/最大化/关闭（关闭 hover 红），双击顶栏最大化/还原；
  虚拟机实测最大化生效、关闭按钮生效。截图 48-rebase-frameless.png。
