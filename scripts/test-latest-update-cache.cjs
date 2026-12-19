'use strict';
// Regression: after a release, a stale jsDelivr @main cache (12h CDN) must
// not make the checker report "已是最新版本" while another source already
// serves the new version. fetchLatest queries all sources in parallel with
// cache-busting and picks the highest version.
const assert = require('node:assert');
const { createUpdateService, LATEST_URLS } = require('../src/native/latest-json-update');

function jsonRes(obj) {
  return { ok: true, status: 200, json: async () => obj };
}

async function main() {
  const seen = [];
  const versions = {
    'rui.lxi.be': '2.0.4',
    'api.github.com': null, // unreachable, as on Rui's PC
    'raw.githubusercontent.com': '2.0.5',
    'cdn.jsdelivr.net': '2.0.3', // stale CDN cache
    'fastly.jsdelivr.net': '2.0.3',
    'gcore.jsdelivr.net': null,
  };
  const fetchImpl = async (url, opts) => {
    seen.push({ url, opts });
    const host = new URL(url).hostname;
    const v = versions[host];
    if (!v) throw new Error('unreachable');
    if (host === 'api.github.com') {
      return jsonRes({ content: Buffer.from(JSON.stringify({ version: v })).toString('base64') });
    }
    return jsonRes({ version: v });
  };
  const service = createUpdateService({ fetchImpl, currentVersion: '2.0.3' });
  const latest = await service.fetchLatest();
  assert.strictEqual(latest.version, '2.0.5', 'must pick highest version across sources');
  assert.strictEqual(seen.length, LATEST_URLS.length, 'must query every source, not stop at first success');
  for (const { url, opts } of seen) {
    assert.match(url, /[?&]t=\d+/, `cache-busting query missing: ${url}`);
    assert.strictEqual(opts.cache, 'no-store');
    assert.strictEqual(opts.headers['Cache-Control'], 'no-cache');
  }

  // All sources down -> honest error, not a fake "up to date".
  const down = createUpdateService({ fetchImpl: async () => { throw new Error('down'); }, currentVersion: '2.0.3' });
  await assert.rejects(() => down.fetchLatest(), /无法获取更新信息/);

  console.log('test-latest-update-cache PASS');
}

main().catch(err => { console.error(err); process.exit(1); });
