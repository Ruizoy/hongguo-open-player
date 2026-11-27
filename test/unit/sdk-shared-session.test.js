// v1.0.1: playback resolves through ONE app-lifetime --serve helper
// session (jk/sdk-playback.js `sharedSession`) instead of a one-shot
// spawn of the PyInstaller helper per episode. These tests pin the
// new session-reuse behavior with a mocked helper process:
//   - consecutive episodes share a single --serve worker;
//   - a worker that dies mid-request is respawned and the current
//     request retried exactly once;
//   - a genuine helper failure (ok:false) is NOT retried and does
//     NOT fall back to a one-shot spawn;
//   - if the replacement worker dies too, resolution falls back to
//     the one-shot --video path (the v1.0 route);
//   - without sharedSession, the one-shot --video route is unchanged.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { after, beforeEach, test } = require('node:test');

const originalLoad = Module._load;
const originalVersions = process.versions;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
const realFs = originalLoad.call(Module, 'node:fs', module, false);
const realChildProcess = originalLoad.call(Module, 'node:child_process', module, false);
const children = [];
const spawnedCalls = [];

Object.defineProperty(process, 'versions', {
    value: { ...originalVersions, electron: '44.11.5' },
    configurable: true,
});
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });

function isSdkPath(value) {
    const text = String(value || '');
    return text.includes('sdk-playback') || text.includes('hongguo-sdk-test');
}

Module._load = function load(request, parent, isMain) {
    if (request === 'electron') {
        return { app: { isPackaged: false, getPath: () => '/tmp/hongguo-sdk-test' } };
    }
    if (request === 'node:fs') {
        return {
            ...realFs,
            statSync: (target, ...rest) => (isSdkPath(target)
                ? { isFile: () => true }
                : realFs.statSync(target, ...rest)),
            mkdirSync: (target, ...rest) => (isSdkPath(target)
                ? undefined
                : realFs.mkdirSync(target, ...rest)),
            realpathSync: (target, ...rest) => (isSdkPath(target)
                ? String(target)
                : realFs.realpathSync(target, ...rest)),
        };
    }
    if (request === 'node:child_process') {
        return {
            ...realChildProcess,
            spawn: (executable, args, opts) => {
                const child = new EventEmitter();
                child.args = args;
                child.stdin = new EventEmitter();
                child.stdin.writes = [];
                child.stdin.write = chunk => {
                    child.stdin.writes.push(String(chunk));
                    return true;
                };
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.killed = false;
                child.kill = () => { child.killed = true; };
                child.unref = () => {};
                children.push(child);
                spawnedCalls.push({ executable, args, opts });
                return child;
            },
        };
    }
    return originalLoad.apply(this, arguments);
};

const {
    resolveSdkPlayback,
    clearSdkModelCache,
    closeSharedSdkPlaybackSession,
} = require('../../src/server/native/jk/sdk-playback');

after(() => {
    closeSharedSdkPlaybackSession();
    Module._load = originalLoad;
    Object.defineProperty(process, 'versions', {
        value: originalVersions,
        configurable: true,
    });
    Object.defineProperty(process, 'platform', originalPlatform);
    Object.defineProperty(process, 'arch', originalArch);
});

beforeEach(() => {
    closeSharedSdkPlaybackSession();
    clearSdkModelCache();
    children.length = 0;
    spawnedCalls.length = 0;
});

const CACHE = '/tmp/hongguo-sdk-test/cache';

async function flush(times = 4) {
    for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve));
}

function lastRequest(child) {
    return JSON.parse(child.stdin.writes[child.stdin.writes.length - 1]);
}

function respondOk(child, model, userAgent = 'ua-serve') {
    const request = lastRequest(child);
    child.stdout.emit('data', Buffer.from(JSON.stringify({
        id: request.id, ok: true, model, userAgent,
    }) + '\n'));
}

test('sharedSession reuses one --serve process across episodes (v1.0.1)', async () => {
    const first = resolveSdkPlayback('50000001', { sharedSession: true, cacheDir: CACHE });
    await flush();
    assert.equal(children.length, 1, 'first episode lazily spawns the resident worker');
    assert.equal(spawnedCalls[0].args[0], '--serve');
    assert.equal(lastRequest(children[0]).video, '50000001');
    respondOk(children[0], { ep: 1 }, 'ua-1');
    assert.deepEqual(await first, { model: { ep: 1 }, userAgent: 'ua-1' });

    const second = resolveSdkPlayback('50000002', { sharedSession: true, cacheDir: CACHE });
    await flush();
    assert.equal(children.length, 1, 'second episode reuses the same worker, no new spawn');
    assert.equal(children[0].stdin.writes.length, 2);
    assert.equal(lastRequest(children[0]).video, '50000002');
    respondOk(children[0], { ep: 2 }, 'ua-2');
    assert.deepEqual(await second, { model: { ep: 2 }, userAgent: 'ua-2' });
});

test('sharedSession retries once on a fresh worker when the helper dies mid-request (v1.0.1)', async () => {
    const pending = resolveSdkPlayback('50000011', { sharedSession: true, cacheDir: CACHE });
    await flush();
    assert.equal(children.length, 1);
    children[0].emit('close', 1);
    await flush();
    assert.equal(children.length, 2, 'the dead worker is respawned for the retry');
    assert.equal(spawnedCalls[1].args[0], '--serve');
    assert.equal(lastRequest(children[1]).video, '50000011', 'the same episode is retried');
    respondOk(children[1], { ep: 11 });
    assert.deepEqual(await pending, { model: { ep: 11 }, userAgent: 'ua-serve' });
});

test('sharedSession neither retries nor falls back when the helper answers ok:false (v1.0.1)', async () => {
    const errors = [];
    const pending = resolveSdkPlayback('50000021', {
        sharedSession: true, cacheDir: CACHE, onError: error => errors.push(error),
    });
    await flush();
    const request = lastRequest(children[0]);
    children[0].stdout.emit('data', Buffer.from(JSON.stringify({
        id: request.id, ok: false, error: 'RuntimeError: fixture session failure',
    }) + '\n'));
    assert.equal(await pending, null);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'SDK_HELPER_FAILED');
    assert.equal(children.length, 1, 'no respawn and no one-shot fallback for a genuine failure');
    assert.equal(children[0].killed, false, 'the worker stays alive after a failure answer');
    assert.ok(spawnedCalls.every(call => call.args[0] !== '--video'));
});

test('sharedSession falls back to one-shot --video when the worker dies twice (v1.0.1)', async () => {
    const pending = resolveSdkPlayback('50000031', { sharedSession: true, cacheDir: CACHE });
    await flush();
    children[0].emit('close', 1);
    await flush();
    assert.equal(children.length, 2, 'first death triggers the single retry');
    children[1].emit('close', 1);
    await flush();
    assert.equal(children.length, 3, 'second death falls back to a one-shot helper');
    assert.deepEqual(spawnedCalls.map(call => call.args[0]), ['--serve', '--serve', '--video']);
    assert.equal(spawnedCalls[2].args[1], '50000031');
    children[2].stdout.emit('data', Buffer.from(JSON.stringify({
        ok: true, model: { ep: 31 }, userAgent: 'ua-oneshot',
    })));
    children[2].emit('close', 0);
    assert.deepEqual(await pending, { model: { ep: 31 }, userAgent: 'ua-oneshot' });
});

test('without sharedSession the one-shot --video route is unchanged (v1.0 regression pin)', async () => {
    const pending = resolveSdkPlayback('50000041', { cacheDir: CACHE });
    await flush();
    assert.equal(children.length, 1);
    assert.equal(spawnedCalls[0].args[0], '--video');
    children[0].stdout.emit('data', Buffer.from(JSON.stringify({
        ok: true, model: { ep: 41 }, userAgent: 'ua-oneshot',
    })));
    children[0].emit('close', 0);
    assert.deepEqual(await pending, { model: { ep: 41 }, userAgent: 'ua-oneshot' });
});
