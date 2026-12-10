const { test } = require('node:test');
const assert = require('node:assert/strict');
const Service = require('../../src/server/services/streamService').constructor;
const tick = () => new Promise(resolve => setImmediate(resolve));

test('downloads serialize, coalesce consumers, and abort only after the last disconnect', async () => {
  const service = new Service();
  const started = [];
  const finish = [];
  service.loadBuffer = async (vid, quality, signal) => {
    started.push({ vid, quality, signal });
    return new Promise((resolve, reject) => {
      finish.push(resolve);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const a = new AbortController(), b = new AbortController();
  const one = service.getDecryptedBuffer('1', '720p', { signal: a.signal });
  const oneAgain = service.getDecryptedBuffer('1', '720p', { signal: b.signal });
  const two = service.getDecryptedBuffer('2');
  await tick();
  assert.equal(started.length, 1);
  const cancelled = assert.rejects(one);
  a.abort(new Error('gone')); await cancelled;
  assert.equal(started[0].signal.aborted, false);
  const cancelledAgain = assert.rejects(oneAgain);
  b.abort(new Error('gone')); await cancelledAgain; await tick();
  assert.equal(started.length, 2);
  finish[1](Buffer.from('2')); await two;
  await tick();
  assert.equal(service.inFlight.size, 0);
});

test('foreground playback supersedes background prefetch', async () => {
  const service = new Service();
  service.loadBuffer = async (vid, _, signal) => vid === '1'
    ? new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) : Buffer.from('2');
  const prefetch = service.getDecryptedBuffer('1', 'auto', { background: true });
  await tick();
  const stopped = assert.rejects(prefetch, /superseded/);
  assert.equal((await service.getDecryptedBuffer('2')).toString(), '2');
  await stopped;
});

test('foreground switch reuses a running background prefetch instead of restarting it', async () => {
  const service = new Service();
  let loadCalls = 0;
  service.loadBuffer = async (vid, quality, signal) => {
    loadCalls++;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => resolve(Buffer.from('ep-' + vid)), 50);
    });
  };
  const bg = service.getDecryptedBuffer('5', 'auto', { background: true });
  await tick(); await tick();
  assert.equal(loadCalls, 1);
  // 切到正在后台预转的同一集：不中止、不重起，等同一份结果。
  const fg = service.getDecryptedBuffer('5', 'auto', {});
  const [bgBuf, fgBuf] = await Promise.all([bg, fg]);
  assert.equal(loadCalls, 1);
  assert.equal(bgBuf.toString(), 'ep-5');
  assert.equal(fgBuf.toString(), 'ep-5');
  assert.equal(service.inFlight.size, 0);
});

test('setBackgroundPrefetchEnabled toggles background prefetch', () => {
  const service = new Service();
  assert.equal(service.backgroundPrefetchEnabled, true);
  service.setBackgroundPrefetchEnabled(false);
  assert.equal(service.backgroundPrefetchEnabled, false);
  service.setBackgroundPrefetchEnabled(true);
  assert.equal(service.backgroundPrefetchEnabled, true);
});

test('prefetchNextEpisodes warms plans and fully prefetches only episodes that need transcode', async () => {
  const service = new Service();
  const planned = [];
  const fullPrefetched = [];
  service.getStreamingPlan = async vid => {
    planned.push(vid);
    return vid === '11' ? { size: 100, read: async function* () {} } : null;
  };
  service.getDecryptedBuffer = async (vid, quality, opts) => {
    assert.equal(opts.background, true);
    fullPrefetched.push(vid);
    return Buffer.from('x');
  };
  service.prefetchNextEpisodes(['11', '12', '13'], 'auto', true);
  service.prefetchNextEpisodes(['11', '12', '13'], 'auto', true); // 重复触发去重
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.deepEqual(planned, ['11', '12']); // 只取前 2 集
  assert.deepEqual(fullPrefetched, ['12']); // 只有建不出计划的 12 要整集预转
});

test('prefetchNextEpisodes does nothing when background prefetch is disabled', async () => {
  const service = new Service({ backgroundPrefetchEnabled: false });
  let calls = 0;
  service.getStreamingPlan = async () => { calls++; return null; };
  service.getDecryptedBuffer = async () => { calls++; return Buffer.from('x'); };
  service.prefetchNextEpisodes(['11', '12'], 'auto', true);
  assert.equal(service.backgroundPrefetchEnabled, false);
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(calls, 0);
  assert.equal(service.prefetchTimers.size, 0);
});

test('loadBuffer runs transcode through the compat queue with live foreground priority', async t => {
  const appSource = require('../../src/server/native/app-source');
  const origFetch = appSource.fetchAppPlayUrl;
  appSource.fetchAppPlayUrl = async () => ({ url: 'http://example.invalid/v.mp4', codec: 'bytevc2', variants: [] });
  t.after(() => { appSource.fetchAppPlayUrl = origFetch; });
  const priorities = [];
  const fakeQueue = {
    acquire: async ({ getPriority }) => { priorities.push(getPriority()); return () => {}; },
    isBusy: () => false, pendingCount: () => 0, isRunning: () => false,
  };
  const service = new Service({ compatQueue: fakeQueue });
  service.downloadFastestMedia = async () => ({ buffer: Buffer.from('raw'), variant: { codec: 'bytevc2', contentKey: '' } });
  service.transcode = async () => Buffer.from('transcoded');
  const signal = new AbortController().signal;
  await service.loadBuffer('9', 'auto', signal, true, () => true);
  await service.loadBuffer('9', 'auto', signal, true, () => false);
  assert.deepEqual(priorities, [1, 2]);
});
