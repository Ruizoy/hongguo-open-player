'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');

const {
  createUpdateService,
  isNewerVersion,
  pickDownloadUrl,
  pickUpdatePackage,
  isAllowedDownloadUrl,
  sha256File,
  copyTreeOver,
  extractZipTo,
  scanLastUpdateResult,
} = require('../../src/server/services/updateService');

test('isNewerVersion compares dotted versions', () => {
  assert.equal(isNewerVersion('1.0.7', '1.0.6'), true);
  assert.equal(isNewerVersion('1.0.6', '1.0.6'), false);
  assert.equal(isNewerVersion('1.0.5', '1.0.6'), false);
  assert.equal(isNewerVersion('1.1', '1.0.9'), true);
  assert.equal(isNewerVersion('', '1.0.6'), false);
});

test('pickDownloadUrl prefers the direct link and falls back to the page link', () => {
  assert.equal(pickDownloadUrl({ zipDirect: 'https://d', zip: 'https://p' }), 'https://d');
  assert.equal(pickDownloadUrl({ zip: 'https://p' }), 'https://p');
  assert.equal(pickDownloadUrl({}), '');
  assert.equal(pickDownloadUrl(null), '');
});

test('isAllowedDownloadUrl only allows https on trusted hosts', () => {
  assert.equal(isAllowedDownloadUrl('https://drive.usercontent.google.com/download?id=1'), true);
  assert.equal(isAllowedDownloadUrl('https://drive.google.com/file/d/1/view'), true);
  assert.equal(isAllowedDownloadUrl('https://github.com/Ruizoy/x/releases'), true);
  assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/x'), true);
  assert.equal(isAllowedDownloadUrl('https://zrz.lxi.be/hongguo-open-player-1.1.7-win-x64.zip'), true);
  assert.equal(isAllowedDownloadUrl('https://other.lxi.be/x.zip'), false);
  assert.equal(isAllowedDownloadUrl('http://drive.google.com/file/d/1/view'), false);
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/update.zip'), false);
  assert.equal(isAllowedDownloadUrl('not a url'), false);
});

test('sha256File hashes file contents', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-update-test-'));
  const file = path.join(dir, 'a.bin');
  fs.writeFileSync(file, 'hello update');
  const expected = crypto.createHash('sha256').update('hello update').digest('hex');
  assert.equal(await sha256File(file), expected);
});

function fakeFetchFor(latest, zipBytes) {
  return async (url) => {
    if (String(url).includes('api.github.com')) {
      return {
        ok: true,
        json: async () => ({ content: Buffer.from(JSON.stringify(latest), 'utf8').toString('base64') }),
      };
    }
    if (String(url) === latest.zipDirect) {
      return {
        ok: true,
        headers: { get: (name) => (name === 'content-length' ? String(zipBytes.length) : null) },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(zipBytes);
            controller.close();
          },
        }),
      };
    }
    throw new Error('unexpected url ' + url);
  };
}

function makeFakeInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-install-'));
  const installDir = path.join(root, 'player');
  fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'resources', 'app.asar'), 'asar');
  const execPath = path.join(installDir, '红果开源播放器.exe');
  fs.writeFileSync(execPath, 'exe');
  return { root, installDir, execPath };
}

async function waitForPhase(service, phase, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (service.getState().phase === phase) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`phase never became ${phase}; now ${service.getState().phase} (${service.getState().error})`);
}

test('update flow downloads, verifies, and self-installs over the install dir', async () => {
  // Build a REAL zip (the installer extracts it) carrying a fake new build.
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-stage-'));
  const stageDir = path.join(stageRoot, 'tree');
  fs.mkdirSync(path.join(stageDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(stageDir, '红果开源播放器.exe'), 'new-exe');
  fs.writeFileSync(path.join(stageDir, 'resources', 'app.asar'), 'new-asar');
  const zip = new AdmZip();
  zip.addLocalFolder(stageDir);
  const zipBytes = zip.toBuffer();
  const latest = {
    version: '9.9.9',
    zip: 'https://drive.google.com/file/d/abc/view',
    zipDirect: 'https://drive.usercontent.google.com/download?id=abc&export=download&confirm=t',
    size: zipBytes.length,
    sha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
  };
  const { installDir, execPath } = makeFakeInstall();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-'));
  let quitCalled = false;
  const service = createUpdateService({
    fetchImpl: fakeFetchFor(latest, zipBytes),
    platform: 'win32',
    execPath,
    tmpRoot,
    currentVersion: '1.0.0',
    quitImpl: () => { quitCalled = true; },
    quitDelayMs: 5,
  });
  assert.equal(service.supportsAutoInstall(), true);
  const started = await service.start();
  assert.equal(started.phase, 'downloading');
  await waitForPhase(service, 'ready');
  const applied = await service.apply();
  assert.equal(applied.phase, 'done');
  assert.equal(fs.readFileSync(execPath, 'utf8'), 'new-exe');
  assert.equal(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8'), 'new-asar');
  const result = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'hongguo-update-9.9.9', 'update-result.json'), 'utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.version, '9.9.9');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(quitCalled, true);
});

test('update flow lands in error phase when the hash does not match', async () => {
  const zipBytes = Buffer.from('tampered bytes');
  const latest = {
    version: '9.9.9',
    zipDirect: 'https://drive.usercontent.google.com/download?id=abc&export=download&confirm=t',
    size: zipBytes.length,
    sha256: '0'.repeat(64),
  };
  const { execPath } = makeFakeInstall();
  const service = createUpdateService({
    fetchImpl: fakeFetchFor(latest, zipBytes),
    platform: 'win32',
    execPath,
    tmpRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-')),
    currentVersion: '1.0.0',
    quitImpl: () => {},
  });
  await service.start();
  await waitForPhase(service, 'error');
  assert.match(service.getState().error, /校验/);
});

test('non-packaged installs report manual mode instead of downloading', async () => {
  const zipBytes = Buffer.from('x');
  const latest = { version: '9.9.9', zipDirect: 'https://drive.usercontent.google.com/download?id=abc' };
  const service = createUpdateService({
    fetchImpl: fakeFetchFor(latest, zipBytes),
    platform: 'win32',
    execPath: 'C:\\node\\node.exe',
    currentVersion: '1.0.0',
  });
  assert.equal(service.supportsAutoInstall(), false);
  const started = await service.start();
  assert.equal(started.phase, 'manual');
});

test('scanLastUpdateResult returns the newest recorded updater result', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-result-'));
  assert.equal(scanLastUpdateResult(root), null);
  const older = path.join(root, 'hongguo-update-1.0.9');
  const newer = path.join(root, 'hongguo-update-1.1.0');
  fs.mkdirSync(older, { recursive: true });
  fs.mkdirSync(newer, { recursive: true });
  fs.writeFileSync(path.join(older, 'update-result.json'), JSON.stringify({ ok: true, version: '1.0.9', message: 'ok', time: '2026-11-28 10:00:00' }));
  fs.writeFileSync(path.join(newer, 'update-result.json'), JSON.stringify({ ok: false, version: '1.1.0', message: 'robocopy failed with exit code 9', time: '2026-11-28 11:00:00' }));
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(older, 'update-result.json'), past, past);
  const result = scanLastUpdateResult(root);
  assert.equal(result.ok, false);
  assert.equal(result.version, '1.1.0');
  assert.match(result.message, /robocopy/);
});

test('copyTreeOver renames a blocked destination aside and installs the new file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-copy-'));
  const srcDir = path.join(root, 'src');
  const dstDir = path.join(root, 'dst');
  fs.mkdirSync(path.join(srcDir, 'resources'), { recursive: true });
  // A directory where the file belongs blocks copyFile the way a locked file does.
  fs.mkdirSync(path.join(dstDir, 'resources', 'app.asar'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'resources', 'app.asar'), 'new-asar');
  fs.writeFileSync(path.join(srcDir, 'app.exe'), 'new-exe');
  fs.writeFileSync(path.join(dstDir, 'app.exe'), 'old-exe');
  const failed = [];
  copyTreeOver(srcDir, dstDir, failed);
  assert.deepEqual(failed, []);
  assert.equal(fs.readFileSync(path.join(dstDir, 'resources', 'app.asar'), 'utf8'), 'new-asar');
  assert.equal(fs.readFileSync(path.join(dstDir, 'app.exe'), 'utf8'), 'new-exe');
  assert.ok(fs.existsSync(path.join(dstDir, 'resources', 'app.asar.hg-old')));
});

test('cleanupOldFiles sweeps stale update caches but keeps the newest zip for reuse', () => {
  const { execPath } = makeFakeInstall();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-'));
  const oldDir = path.join(tmpRoot, 'hongguo-update-9.9.8');
  const newDir = path.join(tmpRoot, 'hongguo-update-9.9.9');
  for (const dir of [oldDir, newDir]) {
    fs.mkdirSync(path.join(dir, 'staging'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'update.zip'), 'zip');
    fs.writeFileSync(path.join(dir, 'staging', 'x'), 'x');
    fs.writeFileSync(path.join(dir, 'update-result.json'), JSON.stringify({ ok: true, version: '9.9.9', message: 'ok', time: 't' }));
  }
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(oldDir, past, past);
  const service = createUpdateService({
    fetchImpl: async () => { throw new Error('not used'); },
    platform: 'win32',
    execPath,
    tmpRoot,
    currentVersion: '1.0.0',
    quitImpl: () => {},
  });
  service.cleanupOldFiles();
  assert.equal(fs.existsSync(path.join(oldDir, 'update.zip')), false);
  assert.equal(fs.existsSync(path.join(oldDir, 'staging')), false);
  assert.equal(fs.existsSync(path.join(oldDir, 'update-result.json')), true);
  assert.equal(fs.existsSync(path.join(newDir, 'update.zip')), true);
  assert.equal(fs.existsSync(path.join(newDir, 'staging')), false);
  assert.equal(fs.existsSync(path.join(newDir, 'update-result.json')), true);
});

test('pickUpdatePackage prefers the patch for eligible installs and falls back otherwise', () => {
  const latest = {
    version: '1.1.2',
    zipDirect: 'https://drive.usercontent.google.com/download?id=full',
    size: 201000000,
    sha256: 'f'.repeat(64),
    patch: {
      zipDirect: 'https://drive.usercontent.google.com/download?id=patch',
      size: 20000000,
      sha256: 'a'.repeat(64),
      minVersion: '1.1.1',
    },
  };
  const eligible = pickUpdatePackage(latest, '1.1.1');
  assert.equal(eligible.kind, 'patch');
  assert.equal(eligible.size, 20000000);
  assert.equal(pickUpdatePackage(latest, '1.1.2').kind, 'patch');
  assert.equal(pickUpdatePackage(latest, '1.0.9').kind, 'full');
  assert.equal(pickUpdatePackage({ ...latest, patch: { ...latest.patch, zipDirect: 'https://evil.example.com/p.zip' } }, '1.1.1').kind, 'full');
  assert.equal(pickUpdatePackage({ version: '1.1.2', zipDirect: latest.zipDirect }, '1.1.1').kind, 'full');
});

test('patch flow downloads only the small package and replaces just app.asar', async () => {
  const patchZip = new AdmZip();
  patchZip.addFile('resources/app.asar', Buffer.from('patched-asar'));
  const patchBytes = patchZip.toBuffer();
  const fullZip = new AdmZip();
  fullZip.addFile('resources/app.asar', Buffer.from('full-asar'));
  const fullBytes = fullZip.toBuffer();
  const latest = {
    version: '9.9.9',
    zipDirect: 'https://drive.usercontent.google.com/download?id=full&export=download&confirm=t',
    size: fullBytes.length,
    sha256: crypto.createHash('sha256').update(fullBytes).digest('hex'),
    patch: {
      zipDirect: 'https://drive.usercontent.google.com/download?id=patch&export=download&confirm=t',
      size: patchBytes.length,
      sha256: crypto.createHash('sha256').update(patchBytes).digest('hex'),
      minVersion: '1.0.0',
    },
  };
  const fetched = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('api.github.com')) {
      return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify(latest), 'utf8').toString('base64') }) };
    }
    fetched.push(u);
    const bytes = u === latest.patch.zipDirect ? patchBytes : fullBytes;
    return {
      ok: true,
      headers: { get: (n) => (n === 'content-length' ? String(bytes.length) : null) },
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
    };
  };
  const { installDir, execPath } = makeFakeInstall();
  const service = createUpdateService({
    fetchImpl,
    platform: 'win32',
    execPath,
    tmpRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-')),
    currentVersion: '1.1.1',
    quitImpl: () => {},
    quitDelayMs: 5,
  });
  await service.start();
  await waitForPhase(service, 'ready');
  assert.deepEqual(fetched, [latest.patch.zipDirect]);
  const applied = await service.apply();
  assert.equal(applied.phase, 'done');
  assert.equal(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8'), 'patched-asar');
  assert.equal(fs.readFileSync(execPath, 'utf8'), 'exe');
});

test('start reuses a verified cached package instead of downloading again', async () => {
  const zip = new AdmZip();
  zip.addFile('红果开源播放器.exe', Buffer.from('new-exe'));
  zip.addFile('resources/app.asar', Buffer.from('new-asar'));
  const zipBytes = zip.toBuffer();
  const latest = {
    version: '9.9.9',
    zipDirect: 'https://drive.usercontent.google.com/download?id=abc&export=download&confirm=t',
    size: zipBytes.length,
    sha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
  };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-'));
  const cacheDir = path.join(tmpRoot, 'hongguo-update-9.9.9');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'update.zip'), zipBytes);
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) {
      return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify(latest), 'utf8').toString('base64') }) };
    }
    throw new Error('the zip must not be downloaded again');
  };
  const { installDir } = makeFakeInstall();
  const service = createUpdateService({
    fetchImpl,
    platform: 'win32',
    execPath: path.join(installDir, '红果开源播放器.exe'),
    tmpRoot,
    currentVersion: '1.0.0',
    quitImpl: () => {},
    quitDelayMs: 5,
  });
  const started = await service.start();
  assert.equal(started.phase, 'ready');
  const applied = await service.apply();
  assert.equal(applied.phase, 'done');
  assert.equal(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8'), 'new-asar');
});

test('extractZipTo writes nested files even when the zip has no directory entries', () => {
  const zip = new AdmZip();
  zip.addFile('resources/app.asar', Buffer.from('asar-bytes'));
  zip.addFile('deep/nested/file.txt', Buffer.from('hello'));
  const zipPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hg-zip-')), 'u.zip');
  fs.writeFileSync(zipPath, zip.toBuffer());
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hg-dest-')), 'staging');
  extractZipTo(zipPath, dest);
  assert.equal(fs.readFileSync(path.join(dest, 'resources', 'app.asar'), 'utf8'), 'asar-bytes');
  assert.equal(fs.readFileSync(path.join(dest, 'deep', 'nested', 'file.txt'), 'utf8'), 'hello');
});

test('pickUpdatePackage collects trusted mirrors for patch and full packages', () => {
  const latest = {
    version: '1.2.8',
    zipDirect: 'https://drive.usercontent.google.com/download?id=full',
    mirrors: ['https://rui.lxi.be/hongguo/1.2.8/full.zip', 'https://evil.example.com/full.zip'],
    size: 100,
    sha256: 'f'.repeat(64),
    patch: {
      zipDirect: 'https://drive.usercontent.google.com/download?id=patch',
      mirrors: ['https://rui.lxi.be/hongguo/1.2.8/patch.zip'],
      size: 10,
      sha256: 'a'.repeat(64),
      minVersion: '1.2.5',
    },
  };
  assert.equal(isAllowedDownloadUrl('https://rui.lxi.be/hongguo/1.2.8/patch.zip'), true);
  assert.deepEqual(pickUpdatePackage(latest, '1.2.7').urls,
    [latest.patch.zipDirect, 'https://rui.lxi.be/hongguo/1.2.8/patch.zip']);
  assert.deepEqual(pickUpdatePackage(latest, '1.2.0').urls,
    [latest.zipDirect, 'https://rui.lxi.be/hongguo/1.2.8/full.zip']);
});

test('download falls back to the lxi mirror when Drive is unreachable', async () => {
  const zip = new AdmZip();
  zip.addFile('resources/app.asar', Buffer.from('mirrored-asar'));
  const zipBytes = zip.toBuffer();
  const sha = crypto.createHash('sha256').update(zipBytes).digest('hex');
  const latest = {
    version: '9.9.9',
    zipDirect: 'https://drive.usercontent.google.com/download?id=full',
    size: zipBytes.length,
    sha256: sha,
    patch: {
      zipDirect: 'https://drive.usercontent.google.com/download?id=patch',
      mirrors: ['https://rui.lxi.be/hongguo/9.9.9/patch.zip'],
      size: zipBytes.length,
      sha256: sha,
      minVersion: '1.0.0',
    },
  };
  const fetched = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('api.github.com')) {
      return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify(latest), 'utf8').toString('base64') }) };
    }
    fetched.push(u);
    if (u.includes('drive.usercontent.google.com')) throw new Error('fetch failed');
    return {
      ok: true,
      headers: { get: (n) => (n === 'content-length' ? String(zipBytes.length) : null) },
      body: new ReadableStream({ start(c) { c.enqueue(zipBytes); c.close(); } }),
    };
  };
  const { installDir, execPath } = makeFakeInstall();
  const service = createUpdateService({
    fetchImpl,
    platform: 'win32',
    execPath,
    tmpRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-')),
    currentVersion: '1.2.7',
    quitImpl: () => {},
    quitDelayMs: 5,
  });
  await service.start();
  await waitForPhase(service, 'ready');
  assert.deepEqual(fetched, [latest.patch.zipDirect, 'https://rui.lxi.be/hongguo/9.9.9/patch.zip']);
  assert.equal((await service.apply()).phase, 'done');
  assert.equal(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8'), 'mirrored-asar');
});
