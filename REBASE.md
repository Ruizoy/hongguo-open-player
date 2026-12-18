# 换底座正式改造（2.0.0-alpha.1）

底座：jackotom/hongguo-drama v9.9.5（GPL-3.0，见 LICENSE/NOTICE，未改动）。
本项目：Ruizoy/hongguo-open-player，appId `com.zfdang.hongguo.openplayer`，
productName「红果开源播放器」。原型阶段记录见 REBASE-PROTOTYPE.md。

## 版本号：2.0.0-alpha.1

- 换底座是破坏性大版本，旧版 1.2.7 → 2.0.0；`2.0.0 > 1.2.7`，
  旧版在线更新的 latest.json 版本比较能正确识别为新版。
- `-alpha.1` 表示未发布：electron-updater `allowPrerelease=false`，
  不会把 alpha 当正式更新推送；应用内更新检查的版本比较已支持
  预发布后缀（2.0.0-alpha.1 < 2.0.0，正式版发布后 alpha 用户能收到提示）。
- 正式发布时去掉后缀发 v2.0.0。

## 在线更新选型：electron-updater（指向 Rui 仓库）

采用新底座原生的 electron-updater + GitHub Releases，
publish 与 build/app-update.yml 指向 `Ruizoy/hongguo-open-player`，
updaterCacheDirName 改为 `hongguo-open-player-updater`。
应用内更新检查（app-update-ipc）、公告源（app-announcements）、
反馈链接（AnnouncementNotice）一并改指向 Rui 仓库，
避免用户收到 jackotom 的更新/公告提示。

不移植旧版 latest.json 多源小包自更新，理由：

1. 新底座的更新 UI、红点、下载进度、macOS 自替换安装已与
   electron-updater 接好；移植 latest.json 要重写 main 进程更新链。
2. 旧小包（patch zip）只换 app.asar，与新底座的包结构
   （sdk-playback、ffmpeg extraResources 等）不兼容。

升级路径：

- 现版 1.2.7 用户升 2.0 正式版：发布侧在旧仓库 latest.json 放
  2.0 全量包（字段示例见 latest.example.json，不带 patch 小包），
  旧更新器下载全量 zip 自安装完成换底座。
- 2.0 之后：走 electron-updater（GitHub Releases + latest.yml），
  发布时需在 Release 附 electron-builder 生成的更新清单。

公告源已指向 Rui 仓库 `announcements/normal.json|emergency.json`；
发布前需把 announcements/ 目录同步到 Rui 仓库（未同步时请求 404，
公告服务静默跳过，不影响使用）。

有意保留上游指向：`src/native/source-pack.js` 的动态取源策略包仍从
jackotom 仓库拉取（Ed25519 签名包，Rui 仓库无此包）；如需切断，
需自建签名包发布链，另行决策。

## 数据迁移（src/native/legacy-migration.js）

首次启动（store.init 后、剧库加载前）检测旧版 `user_data.json` 并导入，
幂等（settings.legacy_migration 标记），失败只记日志不阻断启动。
旧版 productName 与新版相同，userData 目录重合，旧数据在
`<userData>/data/user_data.json`；另查 HONGGUO_DATA_DIR 环境变量、
appData 下「红果开源播放器」/「hongguo-open-player」的 data/、
安装目录 data/。

映射：

- 历史 → data.playback.json（episode_index 旧版为 1 基，直接作 vid_index；
  position_sec→currentTime，updated_at→updatedAt，watched=true，
  knownTotal/acknowledgedTotal 取总集数或当前集）+ 剧库 series 条目
  （标题/封面/当前集 vid 占位，打开时补全分集）。已有更新的进度不回退。
- 收藏 → series 条目标 `favorite: true` + settings.migrated_favorites
  列表（新底座无本地收藏存储，收藏走红果账号官方收藏夹）。
- 偏好 → lightsOff→lights_off_mode、background_compat_transcode 同名、
  danmakuEnabled=false→show_danmaku_controls=false；其余（音量/静音/
  倍速/弹幕样式等，新底座无 settings 对应键）原样保留在
  settings.legacy_preferences，不丢数据，待渲染层接线。
- 搜索历史 → settings.migrated_search_history，渲染层首次读 settings
  时播种到 localStorage（src/searchHistory.js seedSearchHistory，
  本地已有历史时不覆盖）。

测试：`node --test src/native/legacy-migration.test.cjs`。

## 品牌与文案

- package.json：name hongguo-open-player、description 红果短剧播放、
  artifactName/nsis.shortcutName/portable/linux artifactName 去掉
  9.9.5 与「下载器」，统一「红果开源播放器-${version}…」；
  linux executableName hongguo-open-player；win icon build/icon.ico。
- 图标换 Rui 版：build/icon.ico 来自旧版发布包；build/icon.png 由
  icon.ico 的 256px 帧放大到 512（旧仓库 build/ 下无 icon.png/icns
  原文件，1024 主图待补，mac 图标暂用 icon.png 生成）。
- 下载残留文案中性化（只改文案不删代码）：Browse 详情抽屉
  「已下载 x 集/待下载」→「共 x 集/已选 x 集，点选集数直接播放」，
  移动端提示→「点选集数直接播放」；Player 统计→「第 x 集 · 共 y 集」。
  DownloadManager 内部文案未动（入口已隐藏）。
