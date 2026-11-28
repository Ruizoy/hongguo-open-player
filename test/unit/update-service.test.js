'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  createUpdateService,
  isNewerVersion,
  pickDownloadUrl,
  isAllowedDownloadUrl,
  sha256File,
  buildUpdaterScript,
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
  assert.equal(isAllowedDownloadUrl('http://drive.google.com/file/d/1/view'), false);
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/update.zip'), false);
  assert.equal(isAllowedDownloadUrl('not a url'), false);
});

test('buildUpdaterScript waits for the app, expands, robocopies and relaunches', () => {
  const script = buildUpdaterScript({
    pid: 4321,
    zipPath: 'C:\\Temp\\hongguo-update-1.0.7\\update.zip',
    stagingDir: 'C:\\Temp\\hongguo-update-1.0.7\\staging',
    installDir: "C:\\Users\\Admin\\Desktop\\Rui's Player",
    exeName: '红果开源播放器.exe',
    logPath: 'C:\\Temp\\hongguo-update-1.0.7\\update.log',
  });
  assert.match(script, /Wait-Process -Id 4321/);
  assert.ok(script.includes("Expand-Archive -LiteralPath 'C:\\Temp\\hongguo-update-1.0.7\\update.zip'"));
  assert.ok(script.includes("robocopy $staging 'C:\\Users\\Admin\\Desktop\\Rui''s Player' /E /IS"));
  assert.ok(script.includes("Start-Process -FilePath 'C:\\Users\\Admin\\Desktop\\Rui''s Player\\红果开源播放器.exe'"));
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

test('update flow downloads, verifies, and applies via the PowerShell helper', async () => {
  const zipBytes = Buffer.from('fake zip bytes for update');
  const latest = {
    version: '9.9.9',
    zip: 'https://drive.google.com/file/d/abc/view',
    zipDirect: 'https://drive.usercontent.google.com/download?id=abc&export=download&confirm=t',
    size: zipBytes.length,
    sha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
  };
  const { root, execPath } = makeFakeInstall();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-tmp-'));
  const spawned = [];
  const service = createUpdateService({
    fetchImpl: fakeFetchFor(latest, zipBytes),
    platform: 'win32',
    execPath,
    pid: 1234,
    tmpRoot,
    currentVersion: '1.0.0',
    spawnImpl: (...args) => { spawned.push(args); return { unref() {} }; },
    quitImpl: () => {},
  });
  assert.equal(service.supportsAutoInstall(), true);
  const started = await service.start();
  assert.equal(started.phase, 'downloading');
  await waitForPhase(service, 'ready');
  const applied = await service.apply();
  assert.equal(applied.phase, 'applying');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0][0], 'powershell.exe');
  const scriptPath = spawned[0][1][spawned[0][1].indexOf('-File') + 1];
  const scriptRaw = fs.readFileSync(scriptPath, 'utf8');
  assert.equal(scriptRaw.charCodeAt(0), 0xFEFF, 'script carries a UTF-8 BOM for PowerShell 5.1');
  assert.match(scriptRaw, /Wait-Process -Id 1234/);
  assert.ok(fs.existsSync(path.join(tmpRoot, 'hongguo-update-9.9.9', 'update.zip')));
  assert.ok(root.length > 0);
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
    spawnImpl: () => ({ unref() {} }),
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

test('buildUpdaterScript waits for locked files, verifies app.asar and writes a result file', () => {
  const script = buildUpdaterScript({
    pid: 4321,
    zipPath: 'C:\\Temp\\hongguo-update-1.1.0\\update.zip',
    stagingDir: 'C:\\Temp\\hongguo-update-1.1.0\\staging',
    installDir: 'D:\\Player',
    exeName: '红果开源播放器.exe',
    logPath: 'C:\\Temp\\hongguo-update-1.1.0\\update.log',
    version: '1.1.0',
  });
  assert.match(script, /ReadWrite/);
  assert.match(script, /\/R:10 \/W:3/);
  assert.match(script, /Get-FileHash/);
  assert.match(script, /update-result\.json/);
  assert.match(script, /Write-Result \$false/);
});
