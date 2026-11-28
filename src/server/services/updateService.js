// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// One-click self-update for the packaged Windows build.
//
// Flow: the client asks this service to start; the service fetches the
// repo's latest.json (same multi-source chain as the client's version
// check), downloads the release zip in the background with progress,
// verifies size + SHA-256, then — on apply — writes a small PowerShell
// helper that waits for this process to exit, extracts the zip to a
// staging folder, robocopies it over the install directory and relaunches
// the app. User data lives in %APPDATA% (Electron userData), outside the
// install directory, so replacing program files never touches it.
//
// Auto-install is Windows packaged builds only; anything else reports
// phase 'manual' and the client falls back to opening the download page.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const logger = require('./logger');

const LATEST_URLS = [
  'https://api.github.com/repos/Ruizoy/hongguo-open-player/contents/latest.json',
  'https://cdn.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://fastly.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://gcore.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/main/latest.json',
];

function isNewerVersion(remote, local) {
  const r = String(remote || '').split('.').map(n => parseInt(n, 10) || 0);
  const l = String(local || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    if ((r[i] || 0) > (l[i] || 0)) return true;
    if ((r[i] || 0) < (l[i] || 0)) return false;
  }
  return false;
}

function pickDownloadUrl(latest) {
  return String(latest?.zipDirect || latest?.zip || '');
}

function isAllowedDownloadUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'drive.google.com' ||
      h === 'drive.usercontent.google.com' ||
      h.endsWith('.googleusercontent.com') ||
      h === 'github.com' ||
      h.endsWith('.githubusercontent.com');
  } catch (_) {
    return false;
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// The helper runs after the app exits. It must not depend on the app
// directory still being intact, so it lives in the update temp folder.
function buildUpdaterScript({ pid, zipPath, stagingDir, installDir, exeName, logPath, version = '', resultPath = '' }) {
  const result = resultPath || String(logPath).replace(/update\.log$/, 'update-result.json');
  const exePath = `${String(installDir).replace(/[\\/]+$/, '')}\\${exeName}`;
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$log = ${psQuote(logPath)}`,
    'function Log($m) { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format \'yyyy-MM-dd HH:mm:ss\'), $m) -Encoding UTF8 }',
    `$resultPath = ${psQuote(result)}`,
    'function Write-Result($ok, $msg) { try { @{ ok = $ok; version = ' + psQuote(version) + '; message = $msg; time = (Get-Date -Format \'yyyy-MM-dd HH:mm:ss\') } | ConvertTo-Json | Set-Content -LiteralPath $resultPath -Encoding UTF8 } catch {} }',
    'try {',
    "  Log 'updater started'",
    `  Wait-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue`,
    '  Start-Sleep -Seconds 1',
    // The app has exited, but AV/indexing can keep the exe locked briefly;
    // wait until it opens read-write (max ~30s) before copying over it.
    `  $exe = ${psQuote(exePath)}`,
    '  for ($i = 0; $i -lt 30; $i++) {',
    '    try { $fs = [System.IO.File]::Open($exe, \'Open\', \'ReadWrite\', \'None\'); $fs.Close(); break }',
    '    catch { Start-Sleep -Seconds 1 }',
    '  }',
    `  $staging = ${psQuote(stagingDir)}`,
    '  if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }',
    '  New-Item -ItemType Directory -Path $staging -Force | Out-Null',
    `  Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath $staging -Force`,
    `  robocopy $staging ${psQuote(installDir)} /E /IS /R:10 /W:3 /NFL /NDL /NJH /NJS | Out-Null`,
    '  if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }',
    // Verify the payload actually landed: the installed app.asar must hash
    // identically to the staged one, otherwise report failure honestly.
    `  $stagedAsar = Join-Path $staging 'resources\\app.asar'`,
    `  $installedAsar = Join-Path ${psQuote(installDir)} 'resources\\app.asar'`,
    '  if ((Get-FileHash $stagedAsar).Hash -ne (Get-FileHash $installedAsar).Hash) { throw \'app.asar verification failed after copy\' }',
    "  Log 'update installed'",
    "  Write-Result $true 'ok'",
    '} catch {',
    '  Log ("update failed: " + $_.Exception.Message)',
    '  Write-Result $false $_.Exception.Message',
    '} finally {',
    // The script always targets Windows, so join with a backslash even if
    // this code is ever generated or tested on another platform.
    `  Start-Process -FilePath ${psQuote(exePath)}`,
    '}',
    '',
  ];
  return lines.join('\r\n');
}

function scanLastUpdateResult(root) {
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith('hongguo-update-'));
    let best = null;
    for (const entry of entries) {
      const file = path.join(root, entry.name, 'update-result.json');
      try {
        const stat = fs.statSync(file);
        if (best && stat.mtimeMs <= best.mtimeMs) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        best = { ok: data.ok === true, version: String(data.version || ''), message: String(data.message || ''), time: String(data.time || ''), mtimeMs: stat.mtimeMs };
      } catch (_) { /* no result recorded in this dir */ }
    }
    if (best) delete best.mtimeMs;
    return best;
  } catch (_) {
    return null;
  }
}

function defaultQuit() {
  try {
    const electron = require('electron');
    if (electron?.app?.quit) { electron.app.quit(); return; }
  } catch (_) { /* not running under Electron (dev/CLI) */ }
  process.exit(0);
}

function createUpdateService(deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args));
  const platform = deps.platform || process.platform;
  const execPath = deps.execPath || process.execPath;
  const pid = deps.pid || process.pid;
  const tmpRoot = deps.tmpRoot || os.tmpdir();
  const spawnImpl = deps.spawnImpl || spawn;
  const quitImpl = deps.quitImpl || defaultQuit;
  const currentVersion = deps.currentVersion || require('../../../package.json').version;

  let state = { phase: 'idle', version: '', progress: 0, downloaded: 0, total: 0, error: '' };
  let pending = null;
  let running = null;

  function getState() {
    return { ...state, currentVersion };
  }

  function supportsAutoInstall() {
    if (platform !== 'win32') return false;
    const base = path.basename(execPath).toLowerCase();
    if (base === 'node.exe' || base === 'electron.exe') return false;
    try {
      return fs.existsSync(path.join(path.dirname(execPath), 'resources', 'app.asar'));
    } catch (_) {
      return false;
    }
  }

  async function fetchLatest() {
    for (const url of LATEST_URLS) {
      try {
        const res = await fetchImpl(url, { cache: 'no-store' });
        if (!res || !res.ok) continue;
        if (url.includes('api.github.com')) {
          const data = await res.json();
          if (data && data.content) {
            return JSON.parse(Buffer.from(String(data.content), 'base64').toString('utf8'));
          }
          continue;
        }
        return await res.json();
      } catch (_) { /* try the next source */ }
    }
    throw Object.assign(new Error('无法获取更新信息，请检查网络后重试'), { code: 'UPDATE_UNAVAILABLE' });
  }

  async function runDownload(latest) {
    const url = pickDownloadUrl(latest);
    const dir = path.join(tmpRoot, `hongguo-update-${latest.version}`);
    await fs.promises.mkdir(dir, { recursive: true });
    const zipPath = path.join(dir, 'update.zip');
    const res = await fetchImpl(url, { redirect: 'follow' });
    if (!res || !res.ok || !res.body) {
      throw Object.assign(new Error(`下载更新失败（HTTP ${res ? res.status : '无响应'}）`), { code: 'UPDATE_DOWNLOAD_FAILED' });
    }
    const headerTotal = Number(res.headers?.get?.('content-length')) || 0;
    state = { ...state, total: Number(latest.size) || headerTotal };
    let downloaded = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        downloaded += chunk.length;
        const total = state.total;
        state = { ...state, downloaded, progress: total ? Math.min(99, Math.floor((downloaded / total) * 100)) : 0 };
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(zipPath));
    state = { ...state, phase: 'verifying', progress: 100, downloaded };
    const stat = await fs.promises.stat(zipPath);
    if (Number(latest.size) && stat.size !== Number(latest.size)) {
      throw Object.assign(new Error('下载文件大小不完整，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
    }
    if (latest.sha256) {
      const digest = await sha256File(zipPath);
      if (digest.toLowerCase() !== String(latest.sha256).toLowerCase()) {
        throw Object.assign(new Error('下载文件校验不通过，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
      }
    }
    pending = { latest, zipPath, dir };
    state = { ...state, phase: 'ready' };
    logger.info('Update', `更新包已就绪: v${latest.version} (${stat.size} 字节)`);
  }

  async function start() {
    if (running) return getState();
    const latest = await fetchLatest();
    if (!latest?.version || !isNewerVersion(latest.version, currentVersion)) {
      state = { phase: 'idle', version: '', progress: 0, downloaded: 0, total: 0, error: '' };
      return getState();
    }
    if (!isAllowedDownloadUrl(pickDownloadUrl(latest))) {
      throw Object.assign(new Error('更新下载地址不受信任'), { code: 'UPDATE_UNAVAILABLE' });
    }
    state = { phase: 'downloading', version: latest.version, progress: 0, downloaded: 0, total: Number(latest.size) || 0, error: '' };
    if (!supportsAutoInstall()) {
      state = { ...state, phase: 'manual' };
      return getState();
    }
    running = runDownload(latest)
      .catch(error => {
        logger.error('Update', `更新下载失败: ${error.message}`);
        state = { ...state, phase: 'error', error: error.message || '更新失败，请重试' };
      })
      .finally(() => { running = null; });
    return getState();
  }

  async function apply() {
    if (state.phase !== 'ready' || !pending) {
      throw Object.assign(new Error('更新包尚未下载完成'), { code: 'UPDATE_NOT_READY' });
    }
    const installDir = path.dirname(execPath);
    const exeName = path.basename(execPath);
    const stagingDir = path.join(pending.dir, 'staging');
    const logPath = path.join(pending.dir, 'update.log');
    const scriptPath = path.join(pending.dir, 'update.ps1');
    const script = buildUpdaterScript({ pid, zipPath: pending.zipPath, stagingDir, installDir, exeName, logPath, version: pending.latest.version, resultPath: path.join(pending.dir, 'update-result.json') });
    // PowerShell 5.1 needs a BOM to read non-ASCII (Chinese) paths correctly.
    await fs.promises.writeFile(scriptPath, '﻿' + script, 'utf8');
    state = { ...state, phase: 'applying' };
    logger.info('Update', `开始安装更新 v${pending.latest.version}，安装目录: ${installDir}`);
    const child = spawnImpl('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref?.();
    setTimeout(() => { try { quitImpl(); } catch (_) {} }, 3000);
    return getState();
  }

  return { getState, start, apply, fetchLatest, supportsAutoInstall, readLastUpdateResult: () => scanLastUpdateResult(tmpRoot) };
}

const updateService = createUpdateService();

module.exports = {
  updateService,
  createUpdateService,
  isNewerVersion,
  pickDownloadUrl,
  isAllowedDownloadUrl,
  sha256File,
  buildUpdaterScript,
  scanLastUpdateResult,
  LATEST_URLS,
};
