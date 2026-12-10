# 红果开源播放器（混合版）

Windows 桌面红果短剧播放器：解压 zip 后双击 `红果开源播放器.exe` 即可使用，无需安装。

## 这是 fork，改了什么

本仓库的界面与主体代码 fork 自开源项目 hongguo-open-player：

- 上游源头：[zfdang/hongguo-open-player](https://github.com/zfdang/hongguo-open-player)
- 直接基线：[chenweiliang0610/hongguo-open-player](https://github.com/chenweiliang0610/hongguo-open-player)（基线提交 `258115c`，含其 v5 签名修复 PR）

自 1.0 起，本 fork 的播放路线改为**混合架构**，与上游原版的纯 JS 签名路线不同：

1. **播放内核换成 jackotom 的原生 SDK 助手**：播放取源由 [jackotom/hongguo-drama](https://github.com/jackotom/hongguo-drama) 的编译型助手 `hongguo-sdk-playback.exe`（PyInstaller 打包的官方 SDK 解析器）完成，本仓库的 `src/server/native/jk/` 是从其 v8.3 vendored 的对接层（GPL-3.0）。助手二进制不进本仓库，构建时从 jackotom 的发行包放入 `build/sdk-playback/win32-x64/`（见下文构建说明）。助手使用自己持久化的匿名设备（存放在应用数据目录 `sdk-playback/`），注册一次后不轮换。
2. **常驻解析会话（1.0.1）**：助手以 `--serve` 模式常驻、随应用生命周期存活，切集不再每次冷启动进程，切集耗时从约 10 秒降到 1–3 秒；会话失效时自动重启并重试一次。
3. **分集列表改走 openhongguo（1.0.2）**：官网分集页 `vid_list` 缩水为 3 集预览且 ID 改为混淆令牌（jackotom 上游 issue #217）后，分集首选 openhongguo 社区 SDK（npm 包 `openhongguo` 0.4.1）的 `getSeriesBatch` 拉完整数字分集，官网页面与旧 preload 接口降为兜底——链路顺序与 jackotom v8.5 的修复一致。
4. 保留上游的界面与功能，包括 Anime4K 2x 超分与画中画（控制栏按钮可点）、多清晰度自动降档（优先 1080p）等；去掉下载功能，专注播放。

## 版本

| 版本 | 日期 | 内容 |
| --- | --- | --- |
| 1.2.3 | 2026-12-10 | 后台预转码移植（上游 jackotom v9.0）：看当前集时后台把后续 2 集提前解密/转码好，切集直接命中缓存秒开，不再每集等“正在解密”；切集时复用进行中的转码（不中止、不重起），前台转码请求优先插队；转码走单槽优先级队列，同一时间只跑一个 FFmpeg。开关 background_compat_transcode 默认开。播放引擎 exe 与 1.2.2 相同（已验与上游 v9.0 的助手逐字一致，本版未换 exe） |
| 1.2.2 | 2026-12-07 | 修复推荐流幽灵声音：离开推荐流逐个元素停播并摘除播放地址，用户手动暂停后任何自动路径不再自动播起 |
| 1.2.1 | 2026-12-06 | 推荐流每次打开随机换一批：启动时按本地口味加权洗牌（追到一半的仍置顶续播、顺序不变；看完的仍剔除；口味高的仍倾向靠前，但每次打开顺序不同），同一次打开内切频道/续页不重洗；推荐里看够两集才进历史——划过、只看一集的不记历史不存进度（本就有记录的剧与剧场观看不受影响） |
| 1.2.0 | 2026-12-06 | 推荐流上线：打开软件直达「漫剧推荐」，顶栏新增漫剧推荐 / 真人剧推荐双频道（漫剧 = 精品漫剧 + AI 短剧交替合并，真人剧 = 真人短剧），按本地口味排序（追到一半的置顶续播、看完的剔除、常看题材靠前）；滚轮 / ↑↓ 位移动画切换，本集完自动连播、一部完自动滑下一部；横屏剧 cover 铺满全屏、竖屏剧居中原比例、两侧纯色深底；偶发加载失败先静默重试两次；暂停只闪一个图标；「剧星榜」下线 |
| 1.1.9 | 2026-12-06 | 播放秒开移植：HEVC 改为默认硬件解码直出（主进程补齐 jackotom 的 Chromium 开关组：ignore-gpu-blocklist、关 UseChromeOSDirectVideoDecoder），客户端预检探测降为仅参考、不再全局强制转码，解码失败按集兜底走兼容片源；观看页更新横幅置顶可点；更新成功后自动重新打开（app.relaunch）；启动发现新版本直接弹窗。播放引擎 exe 与 1.1.8 相同（jackotom v8.6 的助手与本版所用逐字一致，本版未换 exe） |
| 1.1.8 | 2026-11-30 | 转码画质提升：ByteVC2/HEVC 片源转码由 ultrafast/CRF 25 改为 veryfast/CRF 21（加 10M 码率上限、输出上限放宽至 256 MB），需转码的集数画面更清晰；在线更新下载地址改走国内镜像 zrz.lxi.be |
| 1.0.5 | 2026-11-27 | 检查更新多源化并加入右上角菜单；修复分类翻页偶发空白（游标过期自动重建）；热门搜索新增年代/废土/星际/极寒/乱世/洪荒；真人/漫剧/AI 分类新增「排行榜」浏览 |
| 1.0.4 | 2026-11-27 | 「关于」弹窗新增手动「检查更新」按钮；含 1.0.3 的全部修复 |
| 1.0.3 | 2026-11-27 | 修复画中画时主画面与小窗同时播放；新增在线更新检查（启动时查本仓库 `latest.json`） |
| 1.0.2 | 2026-11-27 | 修复分集加载失败：分集改走 openhongguo `getSeriesBatch`（见上第 3 点） |
| 1.0.1 | 2026-11-26 | 播放助手常驻会话，切集提速 |
| 1.0 | 2026-11-25 | 混合架构首版：本 fork 界面 + jackotom SDK 助手播放内核 |

各版本 zip 下载地址见仓库根目录 `latest.json`（应用内在线更新检查也读这个文件）；后续版本同步发布到本仓库。

## 构建

```bash
npm install
# 把 jackotom hongguo-drama 发行包中的助手放到：
#   build/sdk-playback/win32-x64/hongguo-sdk-playback.exe
npm run build:win   # 产物在 dist-electron/
npm run test:unit   # 单元测试
```

注意：`build/` 下的图标等二进制资源与助手二进制未包含在本次源码同步中（同步通道仅支持文本文件），`.github/workflows/` 也因应用权限限制未同步；需要时请从上游仓库与 jackotom 发行包补齐。`data/openhongguo/` 是本地生成的匿名设备身份，已在 `.gitignore` 中排除，禁止提交。

## 许可

GPL-3.0（沿袭上游 hongguo-open-player 与 vendored 的 jackotom 代码）。
