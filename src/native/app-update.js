const UPDATES_URL = 'https://rui.lxi.be/hongguo';

function versionParts(value) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || ''));
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
  if (!parts.every(Number.isSafeInteger)) return null;
  // 预发布版（如 2.0.0-alpha.1）低于同号正式版：末位记 -1，正式版记 0。
  parts.push(match[4] ? -1 : 0);
  return parts;
}

function manualDownloadUrl(data) {
  const version = String(data?.tag_name || data?.version || '').replace(/^v/, '');
  const candidates = [
    ...(Array.isArray(data?.setupMirrors) ? data.setupMirrors : []),
    data?.setupDirect,
    ...(Array.isArray(data?.mirrors) ? data.mirrors : []),
    data?.zipDirect,
  ];
  for (const candidate of candidates) {
    try {
      const u = new URL(String(candidate || ''));
      if (u.protocol === 'https:' && (u.hostname === 'rui.lxi.be' || u.hostname === 'drive.usercontent.google.com') && !u.pathname.endsWith('/latest.json')) return u.href;
    } catch (_) { /* skip */ }
  }
  return version ? `${UPDATES_URL}/${encodeURIComponent(version)}/hongguo-open-player-setup-${encodeURIComponent(version)}.exe` : `${UPDATES_URL}/`;
}

function availableRelease(data, currentVersion) {
  if (!data || data.draft || data.prerelease) return null;
  const next = versionParts(data.tag_name), current = versionParts(currentVersion);
  if (next && next[3] < 0) return null; // 预发布 tag 不作为更新推送
  if (!next || !current) return null;
  const difference = next.findIndex((part, i) => part !== current[i]);
  if (difference < 0 || next[difference] < current[difference]) return null;
  const changelog = Array.isArray(data.changelog)
    ? data.changelog.map(x => String(x || '').trim()).filter(Boolean).slice(0, 12)
    : String(data.notes || '').split(/[；;\n]/).map(x => x.trim()).filter(Boolean).slice(0, 12);
  return {
    changelog,
    version: data.tag_name.replace(/^v/, '').replace(/^(\d+\.\d+)\.0$/, '$1'),
    // Manual download = setup exe direct link (lxi mirror first), never
    // the raw latest.json manifest.
    url: manualDownloadUrl(data),
  };
}

// electron-updater generic 源的 latest.yml：只取顶层 version 字段。
function parseLatestYml(text) {
  const match = /^version:\s*v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\s*$/m.exec(String(text || ''));
  return match ? { tag_name: `v${match[1]}` } : null;
}

module.exports = { availableRelease, manualDownloadUrl, parseLatestYml, UPDATES_URL };
