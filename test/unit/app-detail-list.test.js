'use strict';

// App 详情分集路（移植 jackotom v9.9.5 fetchAppEpisodeList）：
// openhongguo 匿名 / 官网 / preload 三路被上游限制时，签名 video_detail
// 是唯一能拿到完整数字分集的兜底；空响应或 110001 时轮换 jk 身份重试。

const test = require('node:test');
const assert = require('node:assert/strict');
const { gunzipSync } = require('node:zlib');

const { fetchAppEpisodeList, videoDetailRequest, VIDEO_DETAIL_API } = require('../../src/server/native/jk/app-source');
const { createOpenhongguoSource } = require('../../src/server/native/openhongguo-source');
const { fetchEpisodeListFresh } = require('../../src/server/native/hongguo');

const SID = '7700000000000000001';
const identity = n => ({ device_id: String(1000 + n), iid: String(2000 + n), cdid: `00000000-0000-4000-8000-00000000000${n}` });

function detailResponse(overrides = {}) {
  return {
    code: 0,
    data: {
      video_data: {
        series_id: SID,
        series_title: 'App详情剧',
        series_cover: 'https://p3-novel.byteimg.com/novel-pic/abc~tplv-720x720.heic',
        series_intro: '简介',
        content_type: 1004,
        episode_cnt: 2,
        digg_cnt: 12345,
        video_list: [
          { vid: '7700000000000000102', vid_index: 2, title: '第2集', series_id: SID, digged_count: 7, comment_count: 3 },
          { vid: '7700000000000000101', vid_index: 1, title: '第1集', series_id: SID, cover_url: 'https://img.example/ep1.jpg' },
        ],
        ...overrides,
      },
    },
  };
}

test('videoDetailRequest signs a gzipped video_detail POST with the Redmi profile', () => {
  const req = videoDetailRequest(identity(1), SID);
  assert.ok(req.url.startsWith(`${VIDEO_DETAIL_API}?`));
  const query = new URL(req.url).searchParams;
  assert.equal(query.get('device_brand'), 'Redmi');
  assert.equal(query.get('device_type'), '25053RT47C');
  assert.equal(query.get('version_code'), '74532');
  assert.equal(query.get('device_id'), '1001');
  assert.equal(query.get('iid'), '2001');
  assert.ok(req.headers['x-medusa'] || req.headers['X-Medusa'] || Object.keys(req.headers).some(k => /medusa/i.test(k)),
    'V5 signature headers present');
  const payload = JSON.parse(gunzipSync(req.body).toString('utf8'));
  assert.equal(payload.series_id, SID);
  assert.equal(payload.biz_param.caller_scene, 'single_col');
  assert.equal(payload.biz_param.source, 4);
});

test('fetchAppEpisodeList returns sorted episodes with like counts and display covers', async () => {
  let seen;
  const result = await fetchAppEpisodeList(SID, {}, {
    getIdentity: async () => identity(1),
    resetIdentity: () => { throw new Error('must not rotate on success'); },
    requestJson: async (url, options, deadline) => {
      seen = { url, options, deadline };
      return detailResponse();
    },
  });
  assert.ok(seen.url.startsWith(VIDEO_DETAIL_API));
  assert.equal(seen.options.method, 'POST');
  assert.equal(seen.options.maxContentLength, 8 * 1024 * 1024);
  assert.deepEqual(seen.options.preserveLargeIntegerFields, ['series_id', 'vid']);
  assert.equal(result.source, 'app');
  assert.equal(result.total, 2);
  assert.equal(result.like_count, 12345);
  assert.deepEqual(result.episodes.map(e => e.vid_index), [1, 2]);
  assert.equal(result.episodes[1].like_count, 7);
  assert.equal(result.episodes[1].comment_count, 3);
  assert.ok(!/\.heic/.test(result.cover), 'HEIC cover normalized for display');
});

test('fetchAppEpisodeList rotates identity on 110001 and on empty response', async () => {
  for (const first of [
    async () => ({ code: 110001 }),
    async () => { throw Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE' }); },
  ]) {
    let identities = 0, resets = 0, calls = 0;
    const result = await fetchAppEpisodeList(SID, {}, {
      getIdentity: async () => identity(++identities),
      resetIdentity: () => { resets++; },
      requestJson: async (...args) => (++calls === 1 ? first(...args) : detailResponse()),
    });
    assert.equal(result.total, 2);
    assert.equal(calls, 2);
    assert.equal(resets, 1);
    assert.equal(identities, 2, 'second attempt uses a fresh identity');
  }
});

test('fetchAppEpisodeList gives up after 4 rotating attempts and rejects other business codes', async () => {
  let resets = 0, calls = 0;
  await assert.rejects(fetchAppEpisodeList(SID, {}, {
    getIdentity: async () => identity(1),
    resetIdentity: () => { resets++; },
    requestJson: async () => { calls++; return { code: 110001 }; },
  }), { code: 'BUSINESS_REJECTED', businessCode: 110001 });
  assert.equal(calls, 4);
  assert.equal(resets, 3);

  await assert.rejects(fetchAppEpisodeList(SID, {}, {
    getIdentity: async () => identity(1),
    resetIdentity: () => { throw new Error('must not rotate'); },
    requestJson: async () => ({ code: 1001 }),
  }), { code: 'BUSINESS_REJECTED', businessCode: 1001 });

  await assert.rejects(fetchAppEpisodeList('not-a-number', {}, {
    getIdentity: async () => identity(1),
    requestJson: async () => detailResponse(),
  }), { code: 'INVALID_OPTIONS' });
});

test('episode ladder order: openhongguo -> App detail -> web -> preload', async () => {
  const order = [];
  const fail = name => async () => { order.push(name); throw Object.assign(new Error(`${name} down`), { code: 'EMPTY_RESPONSE' }); };

  order.length = 0;
  const viaApp = await fetchEpisodeListFresh(SID, {}, {
    openhongguoList: fail('openhongguo'),
    appList: async () => { order.push('app'); return { series_id: SID, total: 2, episodes: [], source: 'app' }; },
    webList: fail('web'),
    preloadCall: fail('preload'),
  });
  assert.equal(viaApp.source, 'app');
  assert.deepEqual(order, ['openhongguo', 'app']);

  order.length = 0;
  await assert.rejects(fetchEpisodeListFresh(SID, {}, {
    openhongguoList: fail('openhongguo'),
    appList: fail('app'),
    webList: fail('web'),
    preloadCall: async () => { order.push('preload'); throw new Error('preload empty'); },
  }), /App详情（接口返回空响应）/);
  assert.deepEqual(order, ['openhongguo', 'app', 'web', 'preload']);
});

test('openhongguo list honours the anonymous-limit cooldown gate', async () => {
  let now = 1_000_000, calls = 0;
  const provider = createOpenhongguoSource({
    now: () => now,
    getClient: async () => ({
      async getSeriesBatch() {
        calls++;
        throw Object.assign(new Error('anonymous response was empty'), { code: 'ANONYMOUS_LIMITED' });
      },
      async resetDevice() {},
    }),
  });
  await assert.rejects(provider.list(SID), { code: 'ANONYMOUS_LIMITED' });
  assert.equal(calls, 1);
  // Within cooldown: no real request is issued again.
  await assert.rejects(provider.list(SID), err => err.code === 'ANONYMOUS_LIMITED' && err.cooldown === true);
  assert.equal(calls, 1);
  // Manual reset clears the gate.
  assert.equal(await provider.resetDevice(), true);
  await assert.rejects(provider.list(SID), { code: 'ANONYMOUS_LIMITED' });
  assert.equal(calls, 2);
  // After cooldown expiry requests flow again.
  now += 61_000;
  await assert.rejects(provider.list(SID), { code: 'ANONYMOUS_LIMITED' });
  assert.equal(calls, 3);
});
