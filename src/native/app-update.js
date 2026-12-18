const RELEASES_URL = 'https://github.com/Ruizoy/hongguo-open-player/releases';

function versionParts(value) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || ''));
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
  if (!parts.every(Number.isSafeInteger)) return null;
  // 预发布版（如 2.0.0-alpha.1）低于同号正式版：末位记 -1，正式版记 0。
  parts.push(match[4] ? -1 : 0);
  return parts;
}

function availableRelease(data, currentVersion) {
  if (!data || data.draft || data.prerelease) return null;
  const next = versionParts(data.tag_name), current = versionParts(currentVersion);
  if (next && next[3] < 0) return null; // 预发布 tag 不作为更新推送
  if (!next || !current) return null;
  const difference = next.findIndex((part, i) => part !== current[i]);
  if (difference < 0 || next[difference] < current[difference]) return null;
  return {
    version: data.tag_name.replace(/^v/, '').replace(/^(\d+\.\d+)\.0$/, '$1'),
    // Never open a remote-provided URL; only this project's release page.
    url: `${RELEASES_URL}/tag/${encodeURIComponent(data.tag_name)}`,
  };
}

module.exports = { availableRelease };
