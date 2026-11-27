const { test } = require('node:test');
const assert = require('node:assert/strict');
const appSource = require('../../src/server/native/app-source');
const ohgSource = require('../../src/server/native/openhongguo-source');

// Channel order (v1.0, changed from v1.13.4): the vendored jk engine's
// SDK channel leads; the persistent-device App ladder and the
// openhongguo community channel form one last-resort fallback stage.
// These tests stub all three seams and pin that order.
function ladderEmpty(counter) {
  return async url => {
    if (counter) counter.requests++;
    if (url.includes('register')) return { code: 0, device_id_str: '999', install_id_str: '888' };
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };
}

function fakeOhgResult(vid) {
  const variant = {
    url: `https://example.com/ohg_${vid}.mp4`, contentKey: null, codec: 'h264',
    source: 'openhongguo', vid: String(vid), userAgent: 'okhttp/4.12.0', quality: '1080p',
    width: 1080, height: 1920,
  };
  return { ...variant, variants: [variant], duration: 61 };
}

function fakeJkResult(vid) {
  const variant = {
    url: `https://example.com/jk_${vid}.mp4`, contentKey: null, codec: 'h264',
    source: 'app', vid: String(vid), userAgent: 'okhttp/4.12.0', quality: '720p',
  };
  return { ...variant, variants: [variant], duration: 33 };
}

function stubSeams(t, { requestJson, ohgResolve, jkFetch }) {
  const originalRequest = appSource.requestJson;
  const originalOhg = appSource.openhongguoResolve;
  const originalJk = appSource.jkFetchAppPlayUrl;
  appSource.clearEntryCache();
  appSource.requestJson = requestJson;
  appSource.openhongguoResolve = ohgResolve;
  appSource.jkFetchAppPlayUrl = jkFetch;
  t.after(() => {
    appSource.requestJson = originalRequest;
    appSource.openhongguoResolve = originalOhg;
    appSource.jkFetchAppPlayUrl = originalJk;
    appSource.clearEntryCache();
  });
}

test('openhongguo success in the fallback stage after SDK and ladder fail is returned', async t => {
  let jkCalls = 0;
  const seen = [];
  stubSeams(t, {
    requestJson: ladderEmpty(),
    ohgResolve: async vid => { seen.push(vid); return fakeOhgResult(vid); },
    jkFetch: async () => { jkCalls++; throw new Error('jk SDK unavailable'); },
  });

  const result = await appSource.fetchAppPlayUrl('50001');

  assert.equal(result.source, 'openhongguo');
  assert.equal(result.url, 'https://example.com/ohg_50001.mp4');
  assert.equal(result.duration, 61);
  assert.deepEqual(seen, ['50001']);
  assert.equal(jkCalls, 1, 'the jk SDK channel led and failed before the fallback stage');
});

test('jk SDK success leads and is returned without touching the ladder or openhongguo', async t => {
  const counter = { requests: 0 };
  let jkCalls = 0, ohgCalls = 0;
  stubSeams(t, {
    requestJson: ladderEmpty(counter),
    ohgResolve: async () => { ohgCalls++; throw new Error('openhongguo must not be called'); },
    jkFetch: async vid => { jkCalls++; return fakeJkResult(vid); },
  });

  const result = await appSource.fetchAppPlayUrl('50002');

  assert.equal(jkCalls, 1);
  assert.equal(counter.requests, 0, 'no signed-ladder request may precede the SDK channel');
  assert.equal(ohgCalls, 0);
  assert.equal(result.url, 'https://example.com/jk_50002.mp4');
  assert.equal(result.source, 'app');
  assert.equal(result.duration, 33);
});

test('when all three channels fail the ladder original error is rethrown', async t => {
  stubSeams(t, {
    requestJson: ladderEmpty(),
    ohgResolve: async () => {
      throw Object.assign(new Error('openhongguo: anonymous response was empty'), { code: 'ANONYMOUS_LIMITED' });
    },
    jkFetch: async () => {
      throw Object.assign(new Error('jk engine unavailable'), { code: 'JK_DOWN' });
    },
  });

  await assert.rejects(appSource.fetchAppPlayUrl('50003'), { code: 'EMPTY_RESPONSE' });
});

test('next episode still leads with jk; the openhongguo preferred window then skips the ladder', async t => {
  const counter = { requests: 0 };
  let jkCalls = 0;
  stubSeams(t, {
    requestJson: ladderEmpty(counter),
    ohgResolve: async vid => fakeOhgResult(vid),
    jkFetch: async () => { jkCalls++; throw new Error('jk SDK unavailable'); },
  });

  await appSource.fetchAppPlayUrl('50004');
  const afterFirst = counter.requests;
  assert.ok(afterFirst > 0, 'first episode paid the ladder in the fallback stage');

  const second = await appSource.fetchAppPlayUrl('50005');
  assert.equal(second.source, 'openhongguo');
  assert.equal(counter.requests, afterFirst, 'preferred window must not touch the ladder');
  assert.equal(jkCalls, 2, 'jk leads every episode, including inside the preferred window');
});

test('options.openhongguo=false skips openhongguo and the leading jk result is returned', async t => {
  let ohgCalls = 0;
  stubSeams(t, {
    requestJson: ladderEmpty(),
    ohgResolve: async vid => { ohgCalls++; return fakeOhgResult(vid); },
    jkFetch: async vid => fakeJkResult(vid),
  });

  const result = await appSource.fetchAppPlayUrl('50006', { openhongguo: false });

  assert.equal(ohgCalls, 0);
  assert.equal(result.url, 'https://example.com/jk_50006.mp4');
});

test('openhongguo source maps SDK streams to app variants', () => {
  const playback = {
    episode_id: '60001',
    duration_seconds: 88,
    protected: true,
    streams: [
      { url: 'https://v.example.com/a.mp4', codec: 'bytevc1', definition: '1080p', width: 1080, height: 1920 },
      { url: 'https://v.example.com/b.mp4', codec: 'h264', definition: '720p', width: 720, height: 1280 },
    ],
  };
  const rows = ohgSource.selectStreams(playback, 'auto', true);
  assert.ok(rows.length >= 1);
  const candidates = rows.flatMap(row => ohgSource.candidateFrom(row.stream, playback, 'a'.repeat(32), '60001'));
  assert.ok(candidates.every(c => c.source === 'openhongguo'));
  assert.ok(candidates.every(c => c.contentKey === 'a'.repeat(32)));
  const hevc = candidates.find(c => c.url.includes('a.mp4'));
  assert.equal(hevc.codec, 'hevc');
});
