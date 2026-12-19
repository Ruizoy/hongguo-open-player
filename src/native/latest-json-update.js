// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// One-click self-update for the packaged Windows build.
//
// Flow: the client asks this service to start; the service fetches the
// repo's latest.json (same multi-source chain as the client's version
// check), downloads the release zip in the background with progress and
// verifies size + SHA-256. On apply the app installs the update ITSELF:
// it extracts the zip to a staging folder and copies it over the install
// directory while still running; files locked by the running app are
// renamed aside (Windows allows renaming a running exe/dll) and the new
// file takes their place, with the leftovers cleaned up on next launch.
// No external helper process is spawned: an earlier design ran a hidden
// PowerShell script after exit, which security software on the user's PC
// silently blocked (the script never executed). The outcome is recorded
// in update-result.json and surfaced to the user on the next launch.
// User data lives in %APPDATA% (Electron userData), outside the install
// directory, so replacing program files never touches it.
//
// Auto-install is Windows packaged builds only; anything else reports
// phase 'manual' and the client falls back to opening the download page.

// All file operations in this module MUST bypass Electron's asar-patched fs:
// the patch treats any path ending in .asar as an archive, so writing,
// copying or even stat-ing the staged/installed app.asar through it throws
// "Invalid package <path>" — this is why self-install always failed on real
// machines while plain-Node simulations passed. `original-fs` is Electron's
// unpatched fs; outside Electron (dev/tests) it does not exist and node:fs
// is already unpatched, so falling back is safe.
const fs = (() => {
  try { return require('original-fs'); } catch (_) { return require('node:fs'); }
})();
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const logger = { info: (...a) => console.log('[Update]', ...a), error: (...a) => console.error('[Update]', ...a) };

// Update-check sources. WARNING: jsDelivr serves branch (@main) files from
// a long-lived CDN cache (s-maxage=43200, i.e. up to 12h stale) and raw
// caches for 5 minutes, so "first source that answers wins" reported
// "已是最新版本" right after a release whenever the GitHub API was
// unreachable and a stale jsDelivr copy answered first (2.0.4 rollout).
// fetchLatest() therefore queries ALL sources in parallel with a
// cache-busting query + no-cache headers and picks the HIGHEST version.
// rui.lxi.be hosts a copy of latest.json with no CDN in front of it.
const LATEST_URLS = [
  'https://rui.lxi.be/hongguo/latest.json',
  'https://api.github.com/repos/Ruizoy/hongguo-open-player/contents/latest.json',
  'https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/main/latest.json',
  'https://cdn.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://fastly.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://gcore.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://quantil.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
  'https://testingcf.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
];

function cacheBustedUrl(url, stamp = Date.now()) {
  return `${url}${url.includes('?') ? '&' : '?'}t=${stamp}`;
}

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

// Small-package-first: when latest.json carries a `patch` block (a zip that
// only contains the changed files — in practice resources/app.asar, which
// holds all app code), an install at or above patch.minVersion downloads
// just that. The patch replaces app.asar wholesale, so it upgrades any
// install whose runtime files are unchanged; anything older, or a patch
// hosted somewhere untrusted, falls back to the full package.
// Dual-source mirrors: latest.json may carry a `mirrors` array (same zip,
// same size + SHA-256) next to zipDirect, for the full package and for the
// patch. Downloads try mirrors FIRST, then the primary: Drive is
// unreachable from mainland China without a proxy and rui.lxi.be is slow
// there, while the jsDelivr CDN mirror (fastly node measured ~2.2MB/s from
// a mainland VM, vs lxi stalling under 50KB/s) serves the patch quickly.
// The patch is hosted on jsDelivr as base64 text (`.zip.b64`, ~12MB, under
// jsDelivr's 20MB file cap) because the GitHub connector can only push
// UTF-8 files into the repo; downloadFrom decodes it back to the zip and
// the size + SHA-256 checks run on the decoded bytes.
function collectMirrorUrls(primary, mirrors) {
  const urls = [];
  for (const candidate of [...(Array.isArray(mirrors) ? mirrors : []), primary]) {
    const url = String(candidate || '');
    if (url && isAllowedDownloadUrl(url) && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function pickUpdatePackage(latest, currentVersion) {
  const patch = latest?.patch;
  if (patch && patch.zipDirect &&
      isAllowedDownloadUrl(patch.zipDirect) &&
      !isNewerVersion(String(patch.minVersion || '0.0.0'), String(currentVersion || '0.0.0'))) {
    const urls = collectMirrorUrls(patch.zipDirect, patch.mirrors);
    return {
      kind: 'patch', url: urls[0] || '', urls,
      size: Number(patch.size) || 0, sha256: String(patch.sha256 || ''),
      // jsDelivr mirror format: app.asar brotli-compressed then base64
      // (`.asar.br.b64`, ~5.5MB wire vs 9.2MB zip — brotli crushes the
      // mostly-text asar, and the smaller text file fits GitHub push
      // limits). Verified against asarSize/asarSha256 after decoding.
      asarSize: Number(patch.asarSize) || 0, asarSha256: String(patch.asarSha256 || ''),
      partCount: Number(patch.partCount) || 0,
    };
  }
  const urls = collectMirrorUrls(pickDownloadUrl(latest), latest?.mirrors);
  return { kind: 'full', url: urls[0] || pickDownloadUrl(latest), urls, size: Number(latest?.size) || 0, sha256: String(latest?.sha256 || '') };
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
      h.endsWith('.githubusercontent.com') ||
      // Rui's own LXI.be mirror hosts (release zips mirrored there since
      // 1.1.6; rui.lxi.be is the current dual-source mirror).
      h === 'rui.lxi.be' ||
      // npmmirror (npm 包 hongguo-open-player-update 的 tarball，国内最快源)
      ((h === 'registry.npmmirror.com' || h === 'cdn.npmmirror.com') &&
        u.pathname.includes('/hongguo-open-player-update/')) ||
      h === 'zrz.lxi.be' ||
      // jsDelivr CDN mirror of the patch package (base64 text in the
      // repo's `updates` branch); all five nodes serve it. Mainland VM
      // single-part speeds 2026-12-19: fastly ~605KB/s, cdn ~569,
      // quantil ~402, testingcf ~240, gcore ~47-455 (varies).
      h === 'cdn.jsdelivr.net' ||
      h === 'fastly.jsdelivr.net' ||
      h === 'gcore.jsdelivr.net' ||
      h === 'quantil.jsdelivr.net' ||
      h === 'testingcf.jsdelivr.net' ||
      // Public GitHub raw proxies as extra fallbacks (gh-proxy.org
      // ~225-433KB/s, ghfast.top ~118-161, gh-proxy.com ~57 from the
      // same VM). Only this repo's raw files may be proxied, and the
      // asar size + SHA-256 check after download means a proxy can
      // only hurt availability, never integrity.
      ((h === 'gh-proxy.org' || h === 'ghfast.top' || h === 'gh-proxy.com') &&
        u.pathname.startsWith('/https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/'));
  } catch (_) {
    return false;
  }
}

function isBase64PackageUrl(urlStr) {
  try {
    const p = new URL(String(urlStr || '')).pathname.toLowerCase();
    return p.endsWith('.b64') || p.includes('.b64.part');
  } catch (_) {
    return false;
  }
}

function isAsarBrotliUrl(urlStr) {
  try {
    const p = new URL(String(urlStr || '')).pathname.toLowerCase();
    return p.endsWith('.asar.br.b64') || p.includes('.asar.br.b64.part');
  } catch (_) {
    return false;
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

function formatResultTime(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function writeUpdateResultFile(dir, result) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'update-result.json'), JSON.stringify(result), 'utf8');
  } catch (_) { /* the result file is best-effort */ }
}

// Copy the staged tree over the install directory. A file that cannot be
// overwritten because the running app holds it open is renamed aside
// (Windows permits renaming a running executable and its loaded DLLs)
// and the new file is copied into its place; the renamed leftovers are
// removed by cleanupOldFiles() on the next launch. Files that fail both
// ways are collected in `failed` so the caller can report them honestly.
function copyTreeOver(srcDir, dstDir, failed, rel = '') {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* copy below reports real failures */ }
      copyTreeOver(s, d, failed, r);
    } else if (entry.isFile()) {
      try {
        fs.copyFileSync(s, d);
      } catch (_) {
        try {
          const aside = `${d}.hg-old`;
          try { fs.rmSync(aside, { force: true }); } catch (_) { /* ignore */ }
          fs.renameSync(d, aside);
          fs.copyFileSync(s, d);
        } catch (_) {
          failed.push(r);
        }
      }
    }
  }
}

function removeOldFiles(dir) {
  let removed = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) removed += removeOldFiles(p);
    else if (entry.isFile() && entry.name.endsWith('.hg-old')) {
      try { fs.rmSync(p, { force: true }); removed++; } catch (_) { /* still locked; next launch retries */ }
    }
  }
  return removed;
}

// Extract a zip by hand: adm-zip is used only to parse/decompress, every
// file is written with fs.writeFileSync. adm-zip's own writeFileTo has a
// trap on Windows — when openSync fails it assumes a permissions problem
// and chmodSyncs the (nonexistent) file, surfacing a misleading ENOENT
// that hides the real error; writing ourselves also allows a short retry
// for transient locks (AV scanners briefly hold new files in cache dirs).
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, ms); } catch (_) { /* ignore */ }
}

function writeFileWithRetry(file, data) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.writeFileSync(file, data); return; }
    catch (error) { lastError = error; sleepSync(400); }
  }
  throw lastError;
}

function extractZipTo(zipPath, destDir) {
  let AdmZip;
  try { AdmZip = require('adm-zip'); } catch (_) {
    throw new Error('缺少解压组件，无法自动安装，请改用手动下载');
  }
  const zip = new AdmZip(zipPath);
  for (const entry of zip.getEntries()) {
    const target = path.join(destDir, entry.entryName.replace(/\\/g, '/'));
    const rel = path.relative(destDir, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // zip-slip guard
    if (entry.isDirectory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileWithRetry(target, entry.getData());
  }
}

// The update cache lives in the app's own data dir when running under
// Electron: %TEMP% proved hostile on the user's PC (a helper script was
// blocked there and file creation got interfered with), while the app
// data dir is written by the app all the time without incident.
function defaultCacheRoot() {
  try {
    const electron = require('electron');
    const userData = electron?.app?.getPath?.('userData');
    if (userData) return path.join(userData, 'update-cache');
  } catch (_) { /* not running under Electron (dev/CLI/tests) */ }
  return os.tmpdir();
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

// Done-path exit (1.1.9): relaunch before quitting so a successful update
// brings the player straight back up on the new version, instead of leaving
// the user staring at a closed app (reported on the 1.1.8 rollout).
// app.relaunch() is Electron built-in — no external helper script, so the
// security-software blocking that killed the pre-1.1.1 design cannot recur.
function defaultRelaunchQuit() {
  try {
    const electron = require('electron');
    if (electron?.app?.quit) {
      try { electron.app.relaunch(); } catch (_) { /* relaunch is best-effort */ }
      electron.app.quit();
      return;
    }
  } catch (_) { /* not running under Electron (dev/CLI) */ }
  process.exit(0);
}

function createUpdateService(deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args));
  const platform = deps.platform || process.platform;
  const execPath = deps.execPath || process.execPath;
  const tmpRoot = deps.tmpRoot || defaultCacheRoot();
  const quitImpl = deps.quitImpl || defaultRelaunchQuit;
  const quitDelayMs = deps.quitDelayMs ?? 2500;
  const onState = typeof deps.onState === 'function' ? deps.onState : () => {};
  const emitState = () => { try { onState(getState()); } catch (_) {} };
  const currentVersion = deps.currentVersion || require('../../package.json').version;

  let state = { phase: 'idle', version: '', progress: 0, downloaded: 0, total: 0, error: '' };
  let pending = null;
  let running = null;
  let applying = false;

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

  async function fetchLatestFrom(url, stamp) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 9000) : null;
    try {
      const res = await fetchImpl(cacheBustedUrl(url, stamp), {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res || !res.ok) return null;
      const data = await res.json();
      const latest = url.includes('api.github.com')
        ? (data?.content ? JSON.parse(Buffer.from(String(data.content), 'base64').toString('utf8')) : null)
        : data;
      return latest?.version ? latest : null;
    } catch (_) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchLatest() {
    const stamp = Date.now();
    const results = await Promise.all(LATEST_URLS.map(url => fetchLatestFrom(url, stamp)));
    let best = null;
    for (const latest of results) {
      if (!latest) continue;
      if (!best || isNewerVersion(latest.version, best.version)) best = latest;
    }
    if (best) {
      logger.info('Update', `检查更新多源结果: ${results.map(r => r?.version || '无').join('/')}，取最高 v${best.version}`);
      return best;
    }
    throw Object.assign(new Error('无法获取更新信息，请检查网络后重试'), { code: 'UPDATE_UNAVAILABLE' });
  }

  async function downloadFrom(url, pkg, zipPath) {
    const isB64 = isBase64PackageUrl(url);
    // Split mirror: the base64 text is stored as ~900KB part files
    // (GitHub connector push limit) at `<url>00`, `<url>01`, ...;
    // fetch them in parallel from the CDN and concatenate.
    if (url.endsWith('.part') && pkg.partCount > 0) {
      const partUrls = Array.from({ length: pkg.partCount }, (_, i) => url + String(i).padStart(2, '0'));
      state = { ...state, total: 0, downloaded: 0, progress: 0 };
      const texts = await Promise.all(partUrls.map(async partUrl => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 180000) : null;
        try {
          const res = await fetchImpl(partUrl, { redirect: 'follow', ...(controller ? { signal: controller.signal } : {}) });
          if (!res || !res.ok) throw new Error(`分片下载失败（HTTP ${res ? res.status : '无响应'}）`);
          const text = await res.text();
          state = { ...state, downloaded: state.downloaded + text.length, progress: Math.min(99, Math.floor(((state.downloaded + text.length) / (pkg.partCount * 900000)) * 100)) };
          emitState();
          return text;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }));
      let decoded = Buffer.from(texts.join('').replace(/\s+/g, ''), 'base64');
      if (isAsarBrotliUrl(url)) decoded = require('node:zlib').brotliDecompressSync(decoded);
      fs.writeFileSync(zipPath, decoded);
      state = { ...state, phase: 'verifying', progress: 100 }; emitState();
      const stat = await fs.promises.stat(zipPath);
      const expectedSize = isAsarBrotliUrl(url) ? pkg.asarSize : pkg.size;
      const expectedSha = isAsarBrotliUrl(url) ? pkg.asarSha256 : pkg.sha256;
      if (expectedSize && stat.size !== expectedSize) {
        throw Object.assign(new Error('下载文件大小不完整，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
      }
      if (expectedSha) {
        const digest = await sha256File(zipPath);
        if (digest.toLowerCase() !== expectedSha.toLowerCase()) {
          throw Object.assign(new Error('下载文件校验不通过，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
        }
      }
      return stat;
    }
    // npmmirror tarball: .tgz 内含 package/patch/*.asar.br.b64.partNN，
    // 解出分片拼 base64+brotli 还原 app.asar，校验 asarSize/asarSha256。
    if (url.toLowerCase().endsWith('.tgz')) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 180000) : null;
      try {
        const res = await fetchImpl(url, { redirect: 'follow', ...(controller ? { signal: controller.signal } : {}) });
        if (!res || !res.ok) throw new Error(`npmmirror 下载失败（HTTP ${res ? res.status : '无响应'}）`);
        const buf = Buffer.from(await res.arrayBuffer());
        state = { ...state, downloaded: buf.length, progress: 99 }; emitState();
        const tar = require('node:zlib').gunzipSync(buf);
        const parts = new Map();
        for (let off = 0; off + 512 <= tar.length;) {
          const name = tar.toString('utf8', off, off + 100).replace(/\0.*$/, '');
          const size = parseInt(tar.toString('utf8', off + 124, off + 136).replace(/\0.*$/, '').trim() || '0', 8) || 0;
          if (!name) break;
          const m = name.match(/\.asar\.br\.b64\.part(\d+)$/);
          if (m) parts.set(Number(m[1]), tar.toString('utf8', off + 512, off + 512 + size));
          off += 512 + Math.ceil(size / 512) * 512;
        }
        if (!parts.size || (pkg.partCount && parts.size !== pkg.partCount)) throw new Error('npmmirror 包分片不完整');
        const text = [...parts.keys()].sort((a, b) => a - b).map(k => parts.get(k)).join('');
        const decoded = require('node:zlib').brotliDecompressSync(Buffer.from(text.replace(/\s+/g, ''), 'base64'));
        fs.writeFileSync(zipPath, decoded);
        state = { ...state, phase: 'verifying', progress: 100 }; emitState();
        const stat = await fs.promises.stat(zipPath);
        if (pkg.asarSize && stat.size !== pkg.asarSize) throw Object.assign(new Error('下载文件大小不完整，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
        if (pkg.asarSha256 && (await sha256File(zipPath)).toLowerCase() !== pkg.asarSha256.toLowerCase()) throw Object.assign(new Error('下载文件校验不通过，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
        return stat;
      } finally { if (timer) clearTimeout(timer); }
    }
    // Per-source timeout: an unreachable source (Drive from the mainland)
    // must fail over to the next mirror instead of hanging forever.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 180000) : null;
    const res = await fetchImpl(url, { redirect: 'follow', ...(controller ? { signal: controller.signal } : {}) })
      .catch(error => { if (timer) clearTimeout(timer); throw error; });
    if (!res || !res.ok || !res.body) {
      throw Object.assign(new Error(`下载更新失败（HTTP ${res ? res.status : '无响应'}）`), { code: 'UPDATE_DOWNLOAD_FAILED' });
    }
    const headerTotal = Number(res.headers?.get?.('content-length')) || 0;
    // For base64 packages the wire size is ~4/3 of the zip size; progress
    // tracks wire bytes so the bar stays honest.
    state = { ...state, total: headerTotal || (isB64 ? Math.ceil((pkg.size || 0) * 4 / 3) : pkg.size), downloaded: 0, progress: 0 };
    let downloaded = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        downloaded += chunk.length;
        const total = state.total;
        state = { ...state, downloaded, progress: total ? Math.min(99, Math.floor((downloaded / total) * 100)) : 0 }; emitState();
        cb(null, chunk);
      },
    });
    if (isB64) {
      const chunks = [];
      const collector = new Transform({
        transform(chunk, _enc, cb) { chunks.push(chunk); cb(); },
      });
      await pipeline(Readable.fromWeb(res.body), counter, collector);
      let decoded = Buffer.from(Buffer.concat(chunks).toString('ascii').replace(/\s+/g, ''), 'base64');
      if (isAsarBrotliUrl(url)) {
        decoded = require('node:zlib').brotliDecompressSync(decoded);
      }
      fs.writeFileSync(zipPath, decoded);
    } else {
      await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(zipPath));
    }
    if (timer) clearTimeout(timer);
    state = { ...state, phase: 'verifying', progress: 100, downloaded }; emitState();
    const stat = await fs.promises.stat(zipPath);
    const expectedSize = isAsarBrotliUrl(url) ? pkg.asarSize : pkg.size;
    const expectedSha = isAsarBrotliUrl(url) ? pkg.asarSha256 : pkg.sha256;
    if (expectedSize && stat.size !== expectedSize) {
      throw Object.assign(new Error('下载文件大小不完整，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
    }
    if (expectedSha) {
      const digest = await sha256File(zipPath);
      if (digest.toLowerCase() !== expectedSha.toLowerCase()) {
        throw Object.assign(new Error('下载文件校验不通过，请重试'), { code: 'UPDATE_VERIFY_FAILED' });
      }
    }
    return stat;
  }

  async function runDownload(latest, pkg) {
    const dir = path.join(tmpRoot, `hongguo-update-${latest.version}`);
    await fs.promises.mkdir(dir, { recursive: true });
    const zipPath = path.join(dir, 'update.zip');
    const urls = (Array.isArray(pkg.urls) && pkg.urls.length ? pkg.urls : [pkg.url])
      .filter(u => isAllowedDownloadUrl(u));
    let lastError = null;
    for (const url of urls) {
      try {
        const stat = await downloadFrom(url, pkg, zipPath);
        pending = { latest, zipPath, dir, kind: pkg.kind, format: (isAsarBrotliUrl(url) || url.toLowerCase().endsWith('.tgz')) ? 'asar' : 'zip' };
        state = { ...state, phase: 'ready' }; emitState();
        logger.info('Update', `更新包已就绪: v${latest.version} (${stat.size} 字节，源 ${new URL(url).hostname})`);
        return;
      } catch (error) {
        lastError = error;
        logger.info('Update', `更新源 ${url} 失败（${error.message}），尝试下一个镜像`);
        state = { ...state, phase: 'downloading', progress: 0, downloaded: 0 };
      }
    }
    throw lastError || Object.assign(new Error('下载更新失败'), { code: 'UPDATE_DOWNLOAD_FAILED' });
  }

  async function start(latestOverride) {
    if (running) return getState();
    const latest = latestOverride || await fetchLatest();
    if (!latest?.version || !isNewerVersion(latest.version, currentVersion)) {
      state = { phase: 'idle', version: '', progress: 0, downloaded: 0, total: 0, error: '' };
      return getState();
    }
    const pkg = pickUpdatePackage(latest, currentVersion);
    if (!pkg.urls?.length && !isAllowedDownloadUrl(pkg.url)) {
      throw Object.assign(new Error('更新下载地址不受信任'), { code: 'UPDATE_UNAVAILABLE' });
    }
    state = { phase: 'downloading', version: latest.version, progress: 0, downloaded: 0, total: pkg.size || 0, error: '' };
    if (!supportsAutoInstall()) {
      state = { ...state, phase: 'manual' };
      return getState();
    }
    // A previous attempt may have left the fully downloaded package in the
    // cache (e.g. the install step failed). If it still matches the freshly
    // fetched size + SHA-256, reuse it instead of downloading 200 MB again.
    const cacheDir = path.join(tmpRoot, `hongguo-update-${latest.version}`);
    const cacheZip = path.join(cacheDir, 'update.zip');
    try {
      const stat = await fs.promises.stat(cacheZip);
      if (stat.isFile() && (!pkg.size || stat.size === pkg.size)) {
        const digest = pkg.sha256 ? await sha256File(cacheZip) : '';
        if (!pkg.sha256 || digest.toLowerCase() === pkg.sha256.toLowerCase()) {
          pending = { latest, zipPath: cacheZip, dir: cacheDir, kind: pkg.kind };
          state = { ...state, phase: 'ready', progress: 100, downloaded: stat.size };
          logger.info('Update', `发现已下载的更新包 v${latest.version}，校验通过，跳过下载`);
          return getState();
        }
      }
    } catch (_) { /* no usable cache — download as usual */ }
    running = runDownload(latest, pkg)
      .catch(error => {
        logger.error('Update', `更新下载失败: ${error.message}`);
        state = { ...state, phase: 'error', error: error.message || '更新失败，请重试' };
      })
      .finally(() => { running = null; });
    return getState();
  }

  async function apply() {
    if (applying) return getState();
    if (state.phase !== 'ready' || !pending) {
      throw Object.assign(new Error('更新包尚未下载完成'), { code: 'UPDATE_NOT_READY' });
    }
    applying = true;
    const installDir = path.dirname(execPath);
    const exeName = path.basename(execPath);
    const stagingDir = path.join(pending.dir, 'staging');
    const version = pending.latest.version;
    state = { ...state, phase: 'applying' };
    logger.info('Update', `开始安装更新 v${version}，安装目录: ${installDir}`);
    try {
      await fs.promises.rm(stagingDir, { recursive: true, force: true });
      await fs.promises.mkdir(stagingDir, { recursive: true });
      if (pending.format === 'asar') {
        // jsDelivr fast-source package: the downloaded file IS app.asar.
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.copyFileSync(pending.zipPath, path.join(stagingDir, 'resources', 'app.asar'));
      } else {
        extractZipTo(pending.zipPath, stagingDir);
      }
      if (!fs.existsSync(path.join(stagingDir, 'resources', 'app.asar')) ||
          (pending.kind !== 'patch' && !fs.existsSync(path.join(stagingDir, exeName)))) {
        throw new Error('更新包内容不完整，请改用手动下载');
      }
      const failed = [];
      copyTreeOver(stagingDir, installDir, failed);
      if (failed.length) {
        throw new Error(`有 ${failed.length} 个文件无法替换（${failed[0]}${failed.length > 1 ? ' 等' : ''}），请改用手动下载安装`);
      }
      writeUpdateResultFile(pending.dir, { ok: true, version, message: 'ok', time: formatResultTime() });
      // Free the disk again: staging + zip are ~200 MB of pure cache.
      try { await fs.promises.rm(stagingDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      try { await fs.promises.rm(pending.zipPath, { force: true }); } catch (_) { /* ignore */ }
      state = { ...state, phase: 'done' };
      logger.info('Update', `更新 v${version} 已安装完成，程序将自动重新打开`);
      setTimeout(() => { try { quitImpl(); } catch (_) {} }, quitDelayMs);
    } catch (error) {
      writeUpdateResultFile(pending.dir, { ok: false, version, message: error.message || '安装失败', time: formatResultTime() });
      logger.error('Update', `更新安装失败: ${error.message}`);
      state = { ...state, phase: 'error', error: error.message || '安装更新失败，请改用手动下载' };
    } finally {
      applying = false;
    }
    return getState();
  }

  function cleanupOldFiles() {
    try {
      const cacheDirs = fs.readdirSync(tmpRoot, { withFileTypes: true })
        .filter(e => e.isDirectory() && e.name.startsWith('hongguo-update-'))
        .map(e => {
          const dir = path.join(tmpRoot, e.name);
          let mtime = 0;
          try { mtime = fs.statSync(dir).mtimeMs; } catch (_) { /* ignore */ }
          return { dir, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      cacheDirs.forEach(({ dir }, idx) => {
        if (idx > 0) {
          try { fs.rmSync(path.join(dir, 'update.zip'), { force: true }); } catch (_) { /* ignore */ }
        }
        try { fs.rmSync(path.join(dir, 'staging'), { recursive: true, force: true }); } catch (_) { /* ignore */ }
      });
    } catch (_) { /* no temp root to sweep */ }
    if (!supportsAutoInstall()) return 0;
    return removeOldFiles(path.dirname(execPath));
  }

  return { getState, start, apply, fetchLatest, supportsAutoInstall, cleanupOldFiles, readLastUpdateResult: () => scanLastUpdateResult(tmpRoot) };
}

const updateService = createUpdateService();

module.exports = {
  updateService,
  createUpdateService,
  isNewerVersion,
  pickDownloadUrl,
  pickUpdatePackage,
  isAllowedDownloadUrl,
  isBase64PackageUrl,
  isAsarBrotliUrl,
  sha256File,
  copyTreeOver,
  extractZipTo,
  scanLastUpdateResult,
  cacheBustedUrl,
  LATEST_URLS,
};
