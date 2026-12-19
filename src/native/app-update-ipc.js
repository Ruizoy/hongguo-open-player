/**
 * IPC handlers for in-app update checking, downloading and installation.
 *
 * 更新机制（2.0.1 起，Rui 定）：不用 GitHub Release / electron-updater，
 * 沿用旧版 latest.json 双源机制——检查 latest.json 多源回退（GitHub API
 * → jsDelivr 镜像 → raw），下载全量 zip 双源依次尝试（Google Drive →
 * rui.lxi.be 镜像），大小 + SHA-256 校验，覆盖安装后自动重启。
 * 实现见 ./latest-json-update.js（移植自旧版 updateService）。
 */
const { createUpdateService } = require('./latest-json-update');
const { manualDownloadUrl } = require('./app-update');

function registerAppUpdateIpc({
  ipcMain,
  app,
  shell,
  availableRelease,
  APP_VERSION,
  IS_PREVIEW,
  proc = process,
  getMainWindow,
  getCurrentSettings,
  getProxyStartupFallback,
  sendToRenderer,
  getLatestAppRelease,
  setLatestAppRelease,
  getInstallBlocker,
}) {
  let updateRequest = null;
  let latestData = null;

  const service = createUpdateService({
    currentVersion: APP_VERSION,
    execPath: proc.execPath,
    platform: proc.platform,
    onState: () => sendToRenderer('app-update-state', appUpdateState()),
  });
  try { service.cleanupOldFiles(); } catch (_) { /* best-effort */ }

  function appUpdateSupport() {
    let reason = '';
    if (IS_PREVIEW || !app.isPackaged) {
      reason = '开发或预览版本不支持应用内安装，请使用正式版。';
    } else if (proc.platform !== 'win32') {
      reason = '当前系统请手动下载新版覆盖安装。';
    } else if (!service.supportsAutoInstall()) {
      reason = '当前安装目录不支持自动更新，请手动下载新版覆盖安装。';
    }
    return { supported: !reason, reason };
  }

  function appUpdateState() {
    const support = appUpdateSupport();
    const s = service.getState();
    const status = {
      idle: 'idle', downloading: 'downloading', verifying: 'downloading',
      ready: 'downloaded', applying: 'installing', done: 'installing',
      manual: 'idle', error: 'error',
    }[s.phase] || 'idle';
    return {
      ...support,
      status,
      version: s.version || null,
      percent: s.progress || 0,
      error: s.error || '',
      downloaded: s.phase === 'ready',
    };
  }

  ipcMain.handle('get-app-update-state', () => appUpdateState());

  ipcMain.handle('download-app-update', async () => {
    const support = appUpdateSupport();
    if (!support.supported) return { success: false, error: support.reason, state: appUpdateState() };
    if (!latestData || getCurrentSettings().app_updates_enabled === false) {
      return { success: false, error: '更新信息已失效，请重新检查更新。', state: appUpdateState() };
    }
    try {
      const state = await service.start(latestData);
      sendToRenderer('app-update-state', appUpdateState());
      if (state.phase === 'error') return { success: false, error: state.error || '更新下载失败，请重试。', state: appUpdateState() };
      const deadline = Date.now() + 30 * 60 * 1000;
      while (Date.now() < deadline) {
        const cur = service.getState();
        if (cur.phase === 'ready') return { success: true, state: appUpdateState() };
        if (cur.phase === 'error') return { success: false, error: cur.error || '更新下载失败，请重试。', state: appUpdateState() };
        if (cur.phase === 'idle') return { success: false, error: '更新已取消。', state: appUpdateState() };
        await new Promise(r => setTimeout(r, 500));
      }
      return { success: false, error: '更新下载超时，请重试。', state: appUpdateState() };
    } catch (error) {
      return { success: false, error: error.message || '无法准备应用内更新，请重试。', state: appUpdateState() };
    }
  });

  ipcMain.handle('cancel-app-update', () => ({ success: true, state: appUpdateState() }));

  ipcMain.handle('install-app-update', async () => {
    const blocker = typeof getInstallBlocker === 'function' ? getInstallBlocker() : '';
    if (blocker) return { success: false, error: blocker, state: appUpdateState() };
    try {
      const state = await service.apply();
      sendToRenderer('app-update-state', appUpdateState());
      if (state.phase === 'error') return { success: false, error: state.error || '安装更新失败。', state: appUpdateState() };
      return { success: true, state: appUpdateState() };
    } catch (error) {
      return { success: false, error: error.message || '请先完成更新下载。', state: appUpdateState() };
    }
  });

  ipcMain.handle('check-app-update', async event => {
    const mainWindow = getMainWindow();
    if (getProxyStartupFallback()) return { enabled: false, release: null, error: '请先修复或明确关闭代理。' };
    if (IS_PREVIEW || !mainWindow || event.sender !== mainWindow.webContents) return { enabled: false, release: null };
    if (getCurrentSettings().app_updates_enabled === false) {
      setLatestAppRelease(null); latestData = null;
      return { enabled: false, release: null };
    }
    if (!updateRequest) {
      updateRequest = service.fetchLatest()
        .then(data => {
          const release = data?.version
            ? availableRelease({ tag_name: `v${data.version}`, zipDirect: data.zipDirect, mirrors: data.mirrors, setupMirrors: data.setupMirrors, setupDirect: data.setupDirect, changelog: data.changelog, notes: data.notes }, APP_VERSION)
            : null;
          return { release, data: release ? data : null, error: '' };
        })
        .catch(() => ({ release: null, data: null, error: '暂时无法检查更新，请检查网络后重试。' }))
        .finally(() => { updateRequest = null; });
    }
    const result = await updateRequest;
    const enabled = getCurrentSettings().app_updates_enabled !== false;
    latestData = enabled ? result.data : null;
    const nextRelease = enabled ? result.release : null;
    setLatestAppRelease(nextRelease);
    return { enabled, release: nextRelease, error: enabled ? result.error : '' };
  });

  ipcMain.handle('open-app-update', async event => {
    const mainWindow = getMainWindow();
    if (IS_PREVIEW || !mainWindow || event.sender !== mainWindow.webContents || getCurrentSettings().app_updates_enabled === false) {
      return { success: false, error: '更新信息已失效，请稍后重试' };
    }
    // Manual download must open the setup exe, never raw latest.json.
    // When already on the latest version latestData is null, so fetch the
    // manifest once to get its setup mirror; fall back to the current
    // version's setup path on our own mirror.
    let data = latestData;
    if (!data && !getLatestAppRelease()?.url) {
      try { data = await service.fetchLatest(); } catch (_) { data = null; }
    }
    const url = manualDownloadUrl(data || { version: APP_VERSION });
    try { await shell.openExternal(url); return { success: true }; }
    catch { return { success: false, error: '无法打开浏览器，请稍后重试' }; }
  });

  return { appUpdateSupport, appUpdateState };
}

module.exports = { registerAppUpdateIpc };
