// SPDX-License-Identifier: GPL-3.0-only
// 播放诊断（移植自上游 jackotom/hongguo-drama 9.9「一键诊断」/ 9.9.1
// 侧栏播放诊断，按本仓库服务端结构适配）：汇总版本、平台、播放助手与
// 转码工具状态、代理配置存在性、偏好摘要和最近日志，供用户一键复制反馈。
// 安全口径：绝不输出凭据、完整设备 ID、令牌或账号数据；日志统一脱敏。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// 脱敏：长数字串（设备 ID/iid）、UUID（cdid 等设备标识）、长十六进制串
// （令牌/密钥）、URL 查询串、Authorization/Cookie 头、代理 URL 里的账号
// 密码，一律打码。UUID 与 maskId 同风格：保留头 3 尾 2。
function maskSensitive(text) {
  return String(text ?? '')
    .replace(/(authorization|cookie|token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1<redacted>@')
    .replace(/([?&][a-z0-9_.-]*(?:token|sign|key|auth|session)[a-z0-9_.-]*=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, match => `${match.slice(0, 3)}***${match.slice(-2)}`)
    .replace(/\b\d{12,}\b/g, match => `${match.slice(0, 3)}***${match.slice(-2)}`)
    .replace(/\b[0-9a-f]{32,}\b/gi, '<redacted-hex>');
}

function maskId(value) {
  const text = String(value ?? '');
  if (!text) return '（无）';
  if (text.length <= 6) return '***';
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

function firstExisting(paths, exists = fs.existsSync) {
  for (const candidate of paths) {
    try { if (candidate && exists(candidate)) return candidate; } catch { /* ignore */ }
  }
  return '';
}

// 播放助手（jackotom hongguo-sdk-playback）与 ffmpeg 的候选位置，与构建
// 说明一致：build/sdk-playback/<platform>-<arch>/、打包后 resources 下。
function helperCandidates(rootDir, platform = process.platform, arch = process.arch) {
  const exe = platform === 'win32' ? 'hongguo-sdk-playback.exe' : 'hongguo-sdk-playback';
  const ffmpeg = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return {
    helper: [
      path.join(rootDir, 'build', 'sdk-playback', `${platform}-${arch}`, exe),
      path.join(rootDir, 'build', 'sdk-playback', 'win32-x64', exe),
      process.resourcesPath ? path.join(process.resourcesPath, 'build', 'sdk-playback', `${platform}-${arch}`, exe) : '',
      process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'build', 'sdk-playback', `${platform}-${arch}`, exe) : ''
    ],
    ffmpeg: [
      process.env.HONGGUO_BVC2_FFMPEG || '',
      path.join(rootDir, 'build', 'bytevc2', arch, ffmpeg),
      path.join(rootDir, 'vendor', 'bytevc2', arch, ffmpeg)
    ]
  };
}

function collectDiagnostics(options = {}) {
  const {
    version = '',
    preferences = {},
    recentLogs = [],
    env = process.env,
    rootDir = path.join(__dirname, '../../..'),
    dataDir = env.HONGGUO_DATA_DIR || path.join(rootDir, 'data'),
    exists = fs.existsSync,
    deviceId = '',
    now = new Date()
  } = options;
  const candidates = helperCandidates(rootDir);
  const helperPath = firstExisting(candidates.helper, exists);
  const ffmpegPath = firstExisting(candidates.ffmpeg, exists);
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  const proxySet = proxyKeys.filter(key => env[key]);
  const lines = [
    '红果开源播放器 · 播放诊断',
    `生成时间: ${now.toISOString()}`,
    `版本: ${version || '未知'}`,
    `平台: ${process.platform} ${process.arch}（${os.release()}）`,
    `Node: ${process.version}${process.versions.electron ? ` / Electron: ${process.versions.electron}` : ''}`,
    `进程运行时间: ${Math.round(process.uptime())} 秒`,
    `数据目录: ${dataDir}（${exists(dataDir) ? '存在' : '不存在'}）`,
    `播放助手 hongguo-sdk-playback: ${helperPath ? '已就绪' : '未找到（构建时需放入 build/sdk-playback）'}`,
    `转码工具 ffmpeg: ${ffmpegPath ? '已就绪' : '未找到'}`,
    `设备标识（打码）: ${maskId(deviceId)}`,
    `代理环境变量: ${proxySet.length ? `已设置（${proxySet.join(', ')}，值不显示）` : '未设置'}`,
    `偏好摘要: ${JSON.stringify(preferences)}`,
    '',
    '最近日志（已脱敏）:',
    ...recentLogs.slice(-80).map(line => maskSensitive(line))
  ];
  return { text: lines.join('\n'), helperReady: Boolean(helperPath), ffmpegReady: Boolean(ffmpegPath) };
}

module.exports = { maskSensitive, maskId, helperCandidates, collectDiagnostics };
