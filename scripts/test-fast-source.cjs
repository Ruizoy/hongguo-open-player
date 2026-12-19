// Fast mainland update source: jsDelivr base64 patch mirror must be
// whitelisted, tried before Drive/lxi, and decoded back to the exact zip.
'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pickUpdatePackage, isAllowedDownloadUrl, isBase64PackageUrl, createUpdateService } =
  require('../src/native/latest-json-update.js');

const b64Url = 'https://fastly.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/patch/hongguo-open-player-2.0.6.asar.br.b64.part';
assert.equal(isAllowedDownloadUrl(b64Url), true);
assert.equal(isAllowedDownloadUrl('https://cdn.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/patch/x.zip.b64'), true);
assert.equal(isAllowedDownloadUrl('https://gcore.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/patch/x.zip.b64'), true);
assert.equal(isAllowedDownloadUrl('https://quantil.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/patch/x.asar.br.b64.part'), true);
assert.equal(isAllowedDownloadUrl('https://testingcf.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/patch/x.asar.br.b64.part'), true);
const rawPart = 'https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/updates/patch/x.asar.br.b64.part';
assert.equal(isAllowedDownloadUrl(`https://gh-proxy.org/${rawPart}`), true);
assert.equal(isAllowedDownloadUrl(`https://ghfast.top/${rawPart}`), true);
assert.equal(isAllowedDownloadUrl(`https://gh-proxy.com/${rawPart}`), true);
// Proxies may only fetch this repo's raw files, nothing else.
assert.equal(isAllowedDownloadUrl('https://gh-proxy.org/https://raw.githubusercontent.com/other/repo/main/x'), false);
assert.equal(isAllowedDownloadUrl('https://ghfast.top/https://example.com/x'), false);
assert.equal(isAllowedDownloadUrl('https://evil.jsdelivr.net.evil.com/x'), false);
assert.equal(isBase64PackageUrl(b64Url), true);
assert.equal(isBase64PackageUrl('https://rui.lxi.be/hongguo/2.0.6/patch.zip'), false);

const zipBytes = Buffer.from('fake app.asar bytes for decode test '.repeat(50));
const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
const latest = {
  version: '2.0.6',
  patch: {
    minVersion: '2.0.0',
    size: 999,
    sha256: '0'.repeat(64),
    asarSize: zipBytes.length,
    asarSha256: sha256,
    partCount: 3,
    zipDirect: 'https://drive.usercontent.google.com/download?id=x&export=download',
    mirrors: [b64Url, 'https://rui.lxi.be/hongguo/2.0.6/hongguo-open-player-2.0.6-patch.zip'],
  },
};
const pkg = pickUpdatePackage(latest, '2.0.5');
assert.equal(pkg.kind, 'patch');
assert.equal(pkg.urls[0], b64Url, 'jsDelivr mirror must be tried first');
assert.ok(pkg.urls[pkg.urls.length - 1].includes('drive'), 'Drive must be last fallback');

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-fast-'));
  const b64 = require('node:zlib').brotliCompressSync(zipBytes).toString('base64');
  const service = createUpdateService({
    currentVersion: '2.0.5',
    platform: 'win32',
    execPath: path.join(tmpRoot, 'app', 'hongguo.exe'),
    tmpRoot,
    fetchImpl: async (url) => {
      if (String(url).includes('latest.json')) {
        return { ok: true, status: 200, json: async () => latest, headers: { get: () => null } };
      }
      const m = String(url).match(/\.part(\d\d)$/);
      assert.ok(m, 'expected part url, got ' + url);
      const third = Math.ceil(b64.length / 3);
      const idx = Number(m[1]);
      return new Response(b64.slice(idx * third, (idx + 1) * third), { status: 200 });
    },
  });
  // supportsAutoInstall needs resources/app.asar next to the exe
  fs.mkdirSync(path.join(tmpRoot, 'app', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'app', 'resources', 'app.asar'), 'x');
  await service.start(latest);
  for (let i = 0; i < 50 && service.getState().phase !== 'ready'; i++) {
    if (service.getState().phase === 'error') break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(service.getState().phase, 'ready', JSON.stringify(service.getState()));
  const downloaded = fs.readFileSync(path.join(tmpRoot, 'hongguo-update-2.0.6', 'update.zip'));
  assert.deepEqual(downloaded, zipBytes, 'base64 mirror must decode to exact zip bytes');
  console.log('test-fast-source PASS');
})().catch(error => { console.error(error); process.exit(1); });
