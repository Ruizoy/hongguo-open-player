const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const StreamService = require('../../src/server/services/streamService').constructor;

function mp4Buffer(payload = 'hello') {
  const head = Buffer.alloc(12);
  head.writeUInt32BE(12, 0);
  head.write('ftyp', 4, 'ascii');
  head.write('isom', 8, 'ascii');
  return Buffer.concat([head, Buffer.from(payload.repeat(100))]);
}

test('disk transcode cache: validated reuse, mismatch falls back and cleans up', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new StreamService({ transcodeCacheDir: dir });
  const key = service.cacheKey('123', 'auto', true);
  const buffer = mp4Buffer();
  await service.writeDiskTranscode(key, buffer, { vid: '123', quality: 'auto', allowHevc: true });
  assert.equal(service.hasDiskTranscode(key), true);
  assert.deepEqual(await service.readDiskTranscode(key, { vid: '123', quality: 'auto', allowHevc: true }), buffer);
  // 元数据不匹配（quality 不同）-> 不复用且清理
  assert.equal(await service.readDiskTranscode(key, { vid: '123', quality: '720p', allowHevc: true }), null);
  assert.equal(service.hasDiskTranscode(key), false);
  // 内容被篡改（哈希不符）-> 不复用且清理
  await service.writeDiskTranscode(key, buffer, { vid: '123', quality: 'auto', allowHevc: true });
  const { file } = service.diskTranscodePaths(key);
  const corrupted = Buffer.from(buffer);
  corrupted[corrupted.length - 1] ^= 0xff;
  fs.writeFileSync(file, corrupted);
  assert.equal(await service.readDiskTranscode(key, { vid: '123', quality: 'auto', allowHevc: true }), null);
  assert.equal(fs.existsSync(file), false);
});

test('disk transcode cache: getDecryptedBuffer hits disk without fetching source', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-cache-hit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writer = new StreamService({ transcodeCacheDir: dir });
  const buffer = mp4Buffer('cached');
  await writer.writeDiskTranscode(writer.cacheKey('456', 'auto', true), buffer, { vid: '456', quality: 'auto', allowHevc: true });
  // 新实例（模拟重启）：内存为空，应直接命中磁盘，不走取源
  const reader = new StreamService({ transcodeCacheDir: dir });
  assert.deepEqual(await reader.getDecryptedBuffer('456', 'auto', { allowHevc: true }), buffer);
});

test('disk transcode cache: prune evicts oldest over capacity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-cache-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const buffer = mp4Buffer('x'.repeat(50));
  const service = new StreamService({ transcodeCacheDir: dir, transcodeCacheMaxBytes: buffer.length });
  await service.writeDiskTranscode(service.cacheKey('1', 'auto', true), buffer, { vid: '1', quality: 'auto', allowHevc: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  await service.writeDiskTranscode(service.cacheKey('2', 'auto', true), buffer, { vid: '2', quality: 'auto', allowHevc: true });
  assert.equal(service.hasDiskTranscode(service.cacheKey('1', 'auto', true)), false);
  assert.equal(service.hasDiskTranscode(service.cacheKey('2', 'auto', true)), true);
});
