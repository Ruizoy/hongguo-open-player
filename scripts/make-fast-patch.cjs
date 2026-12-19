// Make the jsDelivr fast-source patch parts for a release.
// Usage: node scripts/make-fast-patch.cjs <app.asar> <version> [outDir]
// Writes <outDir>/patch/hongguo-open-player-<version>.asar.br.b64.partNN
// (~900KB each; GitHub connector push limit) and prints the latest.json
// patch fields. Push the parts to the repo `updates` branch in batches
// of <=3 files, then put the printed `mirrors` array (fastest first,
// mainland VM measured 2026-12-19) into patch.mirrors, followed by the
// rui.lxi.be patch zip; Drive stays as patch.zipDirect (tried last).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const [asarPath, version, outDir = '/tmp/updates-parts'] = process.argv.slice(2);
if (!asarPath || !version) {
  console.error('usage: node scripts/make-fast-patch.cjs <app.asar> <version> [outDir]');
  process.exit(1);
}
const asar = fs.readFileSync(asarPath);
const br = zlib.brotliCompressSync(asar, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
const b64 = br.toString('base64').replace(/(.{76})/g, '$1\n');
const dir = path.join(outDir, 'patch');
fs.mkdirSync(dir, { recursive: true });
const PART = 900 * 1024;
let count = 0;
for (let i = 0; i < b64.length; i += PART, count++) {
  const name = `hongguo-open-player-${version}.asar.br.b64.part${String(count).padStart(2, '0')}`;
  fs.writeFileSync(path.join(dir, name), b64.slice(i, i + PART));
}
const partBase = `patch/hongguo-open-player-${version}.asar.br.b64.part`;
const rawBase = `https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/updates/${partBase}`;
console.log(JSON.stringify({
  asarSize: asar.length,
  asarSha256: crypto.createHash('sha256').update(asar).digest('hex'),
  partCount: count,
  // Fastest first (mainland VM single-part speeds 2026-12-19):
  // fastly ~605KB/s, cdn ~569, gh-proxy.org ~225-433, quantil ~402,
  // testingcf ~240, ghfast.top ~118-161, gcore ~47-455, gh-proxy.com ~57.
  mirrors: [
    `https://fastly.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/${partBase}`,
    `https://cdn.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/${partBase}`,
    `https://gh-proxy.org/${rawBase}`,
    `https://quantil.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/${partBase}`,
    `https://testingcf.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/${partBase}`,
    `https://ghfast.top/${rawBase}`,
    `https://gcore.jsdelivr.net/gh/Ruizoy/hongguo-open-player@updates/${partBase}`,
    `https://gh-proxy.com/${rawBase}`,
  ],
  partsDir: dir,
}, null, 2));
