const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { client, response } = require('./client.test.js');

// 推荐（竖屏推荐流）单元测试：在 client.test.js 的 VM harness 上驱动 app.js 的 setup 状态，
// fetch 全部 mock，验证数据加载、续播口径、选源 URL、按集兜底、连播与分页等纯逻辑路径，
// 以及 1.2.0-test2 的启动直达、满屏结构与本地个性化重排；
// 1.2.0-test4 起切换机制为 transform 位移式状态机（滚轮累积阈值 + rAF 插值 + 落点激活）。

const flush = () => new Promise(resolve => setImmediate(resolve));

function feedClient(extraFetch, overrides) {
  const requests = [];
  const details = {
    s1: {
      series_id: 's1', series_title: '剧一', cover: 'c1', total: 2, intro: '简介一', is_favorite: false,
      episodes: [{ vid: 'a1', vid_index: 1 }, { vid: 'a2', vid_index: 2 }],
      saved_progress: null
    },
    s2: {
      series_id: 's2', series_title: '剧二', cover: 'c2', total: 1, intro: '简介二', is_favorite: true,
      episodes: [{ vid: 'b1', vid_index: 1 }],
      saved_progress: null
    },
    s3: {
      series_id: 's3', series_title: '剧三', cover: 'c3', total: 3, intro: '简介三', is_favorite: false,
      episodes: [{ vid: 'c1', vid_index: 1 }, { vid: 'c2', vid_index: 2 }, { vid: 'c3', vid_index: 3 }],
      saved_progress: { episode_index: 2, position_sec: 33, watched_indexes: [1] }
    }
  };
  const genericPage = (page, ids, hasMore) => response({
    results: ids.map(id => ({ series_id: id, series_title: id, cover: `cover-${id}`, episode_count: 1 })),
    hasMore
  });
  const state = client(async (url, options) => {
    requests.push(url);
    if (extraFetch) {
      const handled = await extraFetch(url, options);
      if (handled) return handled;
    }
    if (url === '/api/history' || url === '/api/favorites') return response([]);
    if (url.startsWith('/api/catalog')) {
      const page = Number(new URLSearchParams(url.split('?')[1]).get('page')) || 1;
      if (page === 1) {
        return response({
          results: [
            { series_id: 's1', series_title: '剧一', cover: 'c1', episode_count: 2 },
            { series_id: 's2', series_title: '剧二', cover: 'c2', episode_count: 1 },
            { series_id: 's3', series_title: '剧三', cover: 'c3', episode_count: 3 },
            { series_id: 'x1', series_title: '剧四', cover: 'c4', episode_count: 1 },
            { series_id: 'x2', series_title: '剧五', cover: 'c5', episode_count: 1 },
            { series_id: 'x3', series_title: '剧六', cover: 'c6', episode_count: 1 }
          ],
          hasMore: true
        });
      }
      if (page === 2) return genericPage(2, ['x4', 'x5', 'x6', 'x7', 'x8', 'x9'], true);
      if (page === 3) return genericPage(3, ['x10', 'x11', 'x12', 'x13', 'x14', 'x15'], true);
      if (page === 4) return genericPage(4, ['x16'], false);
      return response({ results: [], hasMore: false });
    }
    if (url.startsWith('/api/series/')) {
      const id = decodeURIComponent(url.split('/').pop());
      if (details[id]) return response(details[id]);
      return response({
        series_id: id, series_title: id, cover: '', total: 1, intro: '', is_favorite: false,
        episodes: [{ vid: `${id}-v1`, vid_index: 1 }],
        saved_progress: null
      });
    }
    if (url.startsWith('/api/prefetch/')) return response({});
    if (url === '/api/progress') return response({});
    if (url === '/api/client-log') return response({});
    return response({});
  }, overrides);
  return { state, requests };
}

// 注意：feedItems 是 VM realm 里创建的数组，直接 .map 的结果原型与宿主不一致，
// deepStrictEqual 会误报；用宿主 Array.from 归一化
const feedIds = state => Array.from(state.feedItems.value, i => i.series_id);

test('enterFeed preloads three catalog pages into the pool, opens item 1 with the shared stream-url policy', async () => {
  const { state, requests } = feedClient(null, { Math: identityMath() }); // 恒等随机冻结洗牌，本用例按目录原序断言
  await state.enterFeed();
  await flush();
  assert.equal(state.viewMode.value, 'feed');
  assert.equal(state.feedKind.value, 'comic', 'default feed is 漫剧推荐 (comic + ai catalogs merged)');
  assert.equal(state.feedItems.value.length, 18, 'merged pages 1-3 are pooled up front (6+6+6 after dedupe)');
  assert.equal(state.feedIndex.value, 0);
  assert.ok(requests.some(u => u === '/api/catalog?category=comic-drama&page=1'));
  assert.ok(requests.some(u => u === '/api/catalog?category=ai-drama&page=1'));
  assert.ok(requests.some(u => u === '/api/catalog?category=comic-drama&page=2'));
  assert.ok(requests.some(u => u === '/api/catalog?category=comic-drama&page=3'));
  assert.ok(!requests.some(u => u.includes('category=hot-drama')), 'the hot chart no longer feeds the recommendation stream');
  assert.ok(!requests.some(u => u.includes('page=4')), 'no page 4 before nearing the end');
  const first = state.feedItems.value[0];
  assert.ok(first.detail, 'first item detail loaded on activation');
  assert.equal(first.epIndex, 1);
  // 与剧场 currentStreamUrl 同一构造：无 MSE 环境下只有 next_vid 预取参数，HEVC 默认直出（无 hevc=0）
  assert.equal(state.feedStreamUrl(first), '/api/stream/a1?next_vid=a2');
  // 预加载下一部：第二部的详情也被拉取
  assert.ok(state.feedItems.value[1].detail, 'next item detail preloaded');
});

test('app auto-enters the feed on startup once mounted (no nav click needed)', async () => {
  const requests = [];
  const state = client(async url => {
    requests.push(url);
    if (url === '/api/history' || url === '/api/favorites') return response([]);
    if (url.startsWith('/api/catalog')) return response({ results: [{ series_id: 's1', series_title: '剧一', cover: 'c1', episode_count: 1 }], hasMore: false });
    if (url.startsWith('/api/series/')) {
      return response({ series_id: 's1', series_title: '剧一', cover: 'c1', total: 1, intro: '', is_favorite: false, episodes: [{ vid: 'a1', vid_index: 1 }], saved_progress: null });
    }
    return response({});
  }, { setTimeout: (fn) => { fn(); return 1; } });
  state.mountForTest();
  await flush();
  await flush();
  assert.equal(state.viewMode.value, 'feed', 'startup lands directly in the feed view');
  assert.equal(state.feedKind.value, 'comic', 'startup lands in 漫剧推荐, the first feed');
  assert.equal(state.feedItems.value.length, 1);
  assert.ok(state.feedItems.value[0].detail, 'first drama detail loaded for autoplay');
});

test('wheel steps drive a transform transition: preheat at start, activation only at settle', async () => {
  // 手动 rAF 队列：动画帧由测试按时间戳推进，确定性验证 test4 的位移切换状态机
  const rafQueue = [];
  const { state } = feedClient(null, {
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {}
  });
  const pump = (ts) => { const q = rafQueue.splice(0, rafQueue.length); for (const fn of q) fn(ts); };
  await state.enterFeed();
  await flush();
  assert.equal(state.feedIndex.value, 0);
  assert.equal(state.feedVisualIndex.value, 0);
  assert.ok(!state.feedItems.value[2].detail, 'third item detail not loaded yet');
  const wheel = (deltaY) => state.onFeedWheel({ deltaY, deltaMode: 0, preventDefault() {} });

  // 小幅滚动累积未过阈值（50px）：不触发切换
  wheel(30);
  assert.equal(state.feedAnimating.value, false);
  assert.equal(state.feedTargetIndex.value, 0);

  // 再来 30 → 累积 60 过阈值：动画启动、目标 1，但落点（feedIndex）还没变
  const t0 = Date.now();
  wheel(30);
  assert.equal(state.feedAnimating.value, true, 'transition started');
  assert.equal(state.feedTargetIndex.value, 1);
  assert.equal(state.feedIndex.value, 0, 'settled index unchanged during animation');
  await flush();
  assert.ok(state.feedItems.value[2].detail, 'transition start preheats target and the one after it (data only)');
  // test3 落点挂载口径沿用：动画中只拉数据，<video> 窗口仍按落点 feedIndex，不跟视觉位置走
  assert.equal(state.isFeedSlot(2), false, 'video slots stay on the settled window during animation');
  assert.equal(state.isFeedSlot(0), true, 'settled slide keeps its video slot');
  assert.equal(state.isFeedSlot(1), true, 'settled neighbour keeps its video slot');

  // 动画中段：视觉位置是 (0,1) 之间的连续插值，不是跳变
  pump(t0 + 160);
  const mid = state.feedVisualIndex.value;
  assert.ok(mid > 0 && mid < 1, `mid-animation visual index interpolates (got ${mid})`);
  assert.equal(state.feedIndex.value, 0, 'still not settled mid-animation');

  // 动画期间的滚轮被锁定：不改目标、不叠加新切换
  wheel(120);
  assert.equal(state.feedTargetIndex.value, 1, 'wheel locked during animation');

  // 推进到动画终点：视觉位置精确对齐整数，feedIndex 才变更（落点激活）
  pump(t0 + 400);
  assert.equal(state.feedAnimating.value, false);
  assert.equal(state.feedVisualIndex.value, 1, 'visual index lands exactly on the integer');
  assert.equal(state.feedIndex.value, 1, 'activation happens at settle');
  assert.equal(state.isFeedSlot(2), true, 'window follows the settled index');

  // 向上滚（deltaY<0）回上一部，同样走位移动画
  const t1 = Date.now();
  wheel(-120);
  assert.equal(state.feedTargetIndex.value, 0);
  pump(t1 + 400);
  assert.equal(state.feedIndex.value, 0);
  assert.equal(state.feedVisualIndex.value, 0);
});

test('a new goTo mid-animation settles the in-flight transition first, then re-targets', async () => {
  const rafQueue = [];
  const { state } = feedClient(null, {
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {}
  });
  const pump = (ts) => { const q = rafQueue.splice(0, rafQueue.length); for (const fn of q) fn(ts); };
  await state.enterFeed();
  await flush();
  const t0 = Date.now();
  state.feedGoTo(1);
  assert.equal(state.feedAnimating.value, true);
  pump(t0 + 100); // 动画中段
  state.feedGoTo(2); // 中途改目标：先把在飞的动画瞬时落点，再向新目标起步（不排队叠加）
  assert.equal(state.feedIndex.value, 1, 'in-flight transition settled instantly');
  assert.equal(state.feedVisualIndex.value, 1);
  assert.equal(state.feedAnimating.value, true, 'new transition running');
  assert.equal(state.feedTargetIndex.value, 2);
  pump(t0 + 1000);
  assert.equal(state.feedIndex.value, 2);
  assert.equal(state.feedVisualIndex.value, 2);
  assert.equal(state.feedAnimating.value, false);
});

test('feed slide styles are exact stage offsets at rest; multi-step jumps settle instantly', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const off = (i) => Number(/translate3d\(0, (-?[\d.]+)%/.exec(state.feedSlideStyle(i).transform)[1]);
  // 静止时：当前滑块偏移 0（与舞台严丝合缝）、下一部 +100%、上一部 -100%
  assert.equal(off(0), 0);
  assert.equal(off(1), 100);
  state.feedGoTo(3); // 多步跳变不走动画（且默认 harness 无 rAF）：直接落点
  assert.equal(state.feedIndex.value, 3);
  assert.equal(state.feedVisualIndex.value, 3);
  assert.equal(off(3), 0);
  assert.equal(off(2), -100);
  assert.equal(off(4), 100);
});

test('feed resumes from saved_progress episode and position like the theater does', async () => {
  const { state } = feedClient(null, { Math: identityMath() });
  await state.enterFeed();
  const third = state.feedItems.value[2];
  await state.ensureFeedDetail(third);
  assert.equal(third.epIndex, 2);
  assert.equal(third.resumeSec, 33);
});

test('feed episode auto-advance stays in the drama, then moves to the next drama at the end', async () => {
  const { state } = feedClient(null, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0];
  assert.equal(state.advanceFeedEpisode(first), true);
  assert.equal(first.epIndex, 2);
  assert.equal(state.advanceFeedEpisode(first), false, 'no third episode in this drama');
  state.onFeedEnded(first);
  assert.equal(state.feedIndex.value, 1, 'after the final episode the feed moves to the next drama');
});

test('feed decode failure engages the per-episode hevc=0 fallback and prefetches the next episode transcoded', async () => {
  const { state, requests } = feedClient(null, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0];
  assert.equal(state.feedStreamUrl(first), '/api/stream/a1?next_vid=a2');
  const fakeVideo = { error: { code: 3 }, paused: true, currentTime: 0, play: async () => {}, pause() {} };
  await state.onFeedVideoError(first, { target: fakeVideo });
  assert.match(state.feedStreamUrl(first), /[?&]hevc=0(?:&|$)/, 'only this episode falls back to hevc=0');
  assert.ok(requests.some(u => u.startsWith('/api/prefetch/a2') && u.includes('hevc=0')), 'next episode prefetch uses hevc=0');
  // 全局 HEVC 不被判死：第二部的直出 URL 不带 hevc=0
  const second = state.feedItems.value[1];
  assert.doesNotMatch(state.feedStreamUrl(second), /hevc=0/);
});

test('feed 0x0 dimensions on canplay engage the same per-episode fallback', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0];
  state.onFeedCanPlay(first, { target: { videoWidth: 0, videoHeight: 0, duration: 60 } });
  assert.match(state.feedStreamUrl(first), /[?&]hevc=0(?:&|$)/);
});

test('feed terminal failure silently retries before showing the error card, and a retry can still recover', async () => {
  // setTimeout 同步执行：静默重试的 1 秒延迟在测试里立即到期
  const { state } = feedClient(null, { setTimeout: (fn) => { fn(); return 0; } });
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  const errEvent = code => ({ target: { error: { code }, videoWidth: 0, videoHeight: 0, duration: 0, currentTime: 0 } });

  // 第 1 次终局失败（网络 code=2）：不出错误卡，计数 1，且已重建流（refreshTick 增加）
  const tick0 = item.refreshTick;
  await state.onFeedVideoError(item, errEvent(2));
  assert.equal(item.error, '', 'first failure must not surface the error card');
  assert.equal(item.retryCount, 1);
  assert.ok(item.refreshTick > tick0, 'silent retry rebuilds the stream url');

  // 重试后恢复：canplay 清零计数、封面占位淡出
  state.onFeedCanPlay(item, { target: { videoWidth: 1080, videoHeight: 1920, duration: 60 } });
  assert.equal(item.retryCount, 0);
  assert.equal(item.error, '');
  assert.equal(item.frameShown, true);
});

test('feed error card appears only after the silent retries are exhausted', async () => {
  const { state } = feedClient(null, { setTimeout: (fn) => { fn(); return 0; } });
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  const errEvent = code => ({ target: { error: { code }, videoWidth: 0, videoHeight: 0, duration: 0, currentTime: 0 } });
  await state.onFeedVideoError(item, errEvent(2));
  assert.equal(item.error, '');
  await state.onFeedVideoError(item, errEvent(2));
  assert.equal(item.error, '', 'second failure still silent');
  assert.equal(item.retryCount, 2);
  await state.onFeedVideoError(item, errEvent(2));
  assert.match(item.error, /视频流读取中断/, 'error card shows after 2 silent retries');
  // 手动重试清零计数并收起错误卡
  state.retryFeedItem(item);
  assert.equal(item.error, '');
  assert.equal(item.retryCount, 0);
});

test('feed code=4 terminal failure also goes through the silent retries first', async () => {
  const { state } = feedClient(null, { setTimeout: (fn) => { fn(); return 0; } });
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  const errEvent = { target: { error: { code: 4 }, videoWidth: 0, videoHeight: 0, duration: 0, currentTime: 0 } };
  await state.onFeedVideoError(item, errEvent);
  assert.equal(item.error, '', 'code=4 first failure stays silent');
  assert.equal(item.retryCount, 1);
  await state.onFeedVideoError(item, errEvent);
  await state.onFeedVideoError(item, errEvent);
  assert.match(item.error, /视频源加载或格式异常/);
});

test('feed paginates through the same catalog endpoint when nearing the end', async () => {
  const { state, requests } = feedClient();
  await state.enterFeed();
  await flush();
  assert.equal(state.feedItems.value.length, 18);
  state.setFeedIndex(15);
  await flush();
  await flush();
  assert.equal(state.feedItems.value.length, 19, 'page 4 appended near the end');
  assert.equal(state.feedHasMore.value, false);
  assert.ok(requests.some(u => u === '/api/catalog?category=comic-drama&page=4'));
});

test('test builds skip the automatic update check; release builds still see it', async () => {
  const makeFetch = version => async url => {
    if (url === '/api/system/version') return response({ version });
    if (url === '/api/system/update/check') return response({ latest: { version: '9.9.9', zip: 'https://example.invalid/x.zip', notes: '' } });
    return { ok: false, json: async () => ({}) };
  };
  const testState = client(makeFetch('1.2.0-test2'));
  await testState.checkForUpdate();
  assert.equal(testState.updateInfo.value, null, 'test build must not surface the release channel update');
  const relState = client(makeFetch('1.2.0'));
  await relState.checkForUpdate();
  assert.equal(relState.updateInfo.value?.version, '9.9.9', 'release build still receives update prompts');
});

// ---------- 1.2.0-test2 本地个性化重排 ----------

function tasteClient({ catalog, history = [], favorites = [], details = {} }, overrides) {
  return feedClient(async url => {
    if (url === '/api/history') return response(history);
    if (url === '/api/favorites') return response(favorites);
    if (url.startsWith('/api/catalog')) {
      const page = Number(new URLSearchParams(url.split('?')[1]).get('page')) || 1;
      if (typeof catalog === 'function') return catalog(page);
      return page === 1 ? response(catalog) : response({ results: [], hasMore: false });
    }
    if (url.startsWith('/api/series/')) {
      const id = decodeURIComponent(url.split('/').pop());
      if (details[id]) return response(details[id]);
    }
    return null;
  }, overrides);
}

const dramaRow = (id, tags, episode_count = 8) => ({ series_id: id, series_title: id, cover: `cover-${id}`, episode_count, tags });

// ---------- 1.2.1 洗牌测试用的 Math 注入（VM sandbox 的 Math 可被 overrides 覆盖） ----------
// 固定种子 PRNG（mulberry32）：同一种子必然同序，杜绝概率性 flaky 断言
function seededMath(seed) {
  let a = seed >>> 0;
  const m = {};
  for (const k of Object.getOwnPropertyNames(Math)) m[k] = Math[k];
  m.random = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return m;
}

// random 恒近 1：Fisher–Yates 每步 j==i（恒等洗牌）、加权采样 key 按权重单调——
// 给只验结构（合并/切流/缓存）不验顺序的用例保住旧的确定性断言
function identityMath() {
  const m = {};
  for (const k of Object.getOwnPropertyNames(Math)) m[k] = Math[k];
  m.random = () => 0.999999999;
  return m;
}

const sortedIds = state => [...feedIds(state)].sort();

test('personalized ranking: in-progress boosted toward the front, favorite-genre ahead, finished removed', async () => {
  const { state } = tasteClient({
    catalog: {
      results: [
        dramaRow('a', ['都市']), dramaRow('b', ['古装']), dramaRow('c', ['悬疑']),
        dramaRow('d', []), dramaRow('h1', ['都市'], 10), dramaRow('h2', ['古装'], 3)
      ],
      hasMore: false
    },
    history: [
      { series_id: 'h1', episode_index: 2, position_sec: 120, duration_sec: 600, watched_indexes: [1] },
      { series_id: 'h2', episode_index: 3, position_sec: 595, duration_sec: 600, watched_indexes: [1, 2, 3] },
      { series_id: 'hx', episode_index: 1, position_sec: 10, duration_sec: 500, watched_indexes: [1] }
    ],
    favorites: [{ series_id: 'fav1', episode_count: 6 }],
    details: { fav1: { tags: ['古装'] } }
  }, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  // 画像：古装 = 收藏 3 + h2 历史 1 = 4；都市 = h1 历史 1。h2 已看完剔除。
  // 1.2.4：h1 追一半不再硬置顶，改走加权加分（权重 1+1+5=7），仍排在最前；
  // 恒等随机下加权抽签退化为按权重降序（确定性断言），跨启动的首部位移由下面的洗牌统计测试覆盖。
  // 权重：h1=7（追一半+5）、b=5（古装4）、a=2（都市1）、c=d=1 → [h1, b, a, c, d]
  const ids = feedIds(state);
  assert.deepEqual(ids, ['h1', 'b', 'a', 'c', 'd']);
  assert.ok(!ids.includes('h2'));
});

test('personalized ranking: cold start with too little local data shuffles the hot pool without filtering', async () => {
  const { state } = tasteClient({
    catalog: {
      results: [dramaRow('a', ['都市']), dramaRow('b', ['古装']), dramaRow('h2', ['古装'], 3)],
      hasMore: false
    },
    history: [
      { series_id: 'h2', episode_index: 3, position_sec: 595, duration_sec: 600, watched_indexes: [1, 2, 3] }
    ],
    favorites: []
  });
  await state.enterFeed();
  await flush();
  // 历史+收藏只有 1 条 < 冷启动阈值 3：不按口味排、连看完的也不剔除，只纯洗牌（集合不变）
  assert.deepEqual(sortedIds(state), ['a', 'b', 'h2']);
});

test('personalized ranking: empty history and favorites shuffle the raw hot pool as-is', async () => {
  const { state } = tasteClient({
    catalog: { results: [dramaRow('a', ['都市']), dramaRow('b', ['古装'])], hasMore: false },
    history: [],
    favorites: []
  });
  await state.enterFeed();
  await flush();
  // 冷启动纯洗牌：不丢不重，集合与热门池一致
  assert.deepEqual(sortedIds(state), ['a', 'b']);
});

test('personalized ranking: finished dramas backfill in original order when the pool drops below the floor', async () => {
  const finishedEntry = id => ({ series_id: id, episode_index: 2, position_sec: 595, duration_sec: 600, watched_indexes: [1, 2] });
  const { state } = tasteClient({
    catalog: {
      results: [
        dramaRow('k1', [], 2), dramaRow('k2', [], 2), dramaRow('k3', [], 2),
        dramaRow('k4', [], 2), dramaRow('k5', [], 9), dramaRow('k6', [], 9)
      ],
      hasMore: false
    },
    history: [finishedEntry('k1'), finishedEntry('k2'), finishedEntry('k3'), finishedEntry('k4')],
    favorites: [{ series_id: 'fav9', episode_count: 3 }],
    details: { fav9: { tags: [] } }
  });
  await state.enterFeed();
  await flush();
  // 未看完只剩 k5/k6（2 部 < 下限 5）→ 按目录原序回补 k1/k2/k3 到 5 部，k4 仍剔除；
  // k5/k6 是仅剩的未看完（无分，参与洗牌，两者相对顺序不定），回补段顺序口径不变
  const ids = feedIds(state);
  assert.equal(ids.length, 5);
  assert.deepEqual([...ids.slice(0, 2)].sort(), ['k5', 'k6']);
  assert.deepEqual(ids.slice(2), ['k1', 'k2', 'k3']);
  assert.ok(!ids.includes('k4'));
});

test('personalized ranking: paginated candidates are scored within their batch and appended without moving shown items', async () => {
  const page = (results, hasMore) => response({ results, hasMore });
  const { state } = tasteClient({
    catalog: p => {
      if (p === 1) return page([dramaRow('m1', ['都市']), dramaRow('m2', []), dramaRow('m3', []), dramaRow('m4', []), dramaRow('m5', []), dramaRow('m6', [])], true);
      if (p === 4) return page([dramaRow('z2', []), dramaRow('z1', ['古装'])], false);
      return page([], true);
    },
    history: [{ series_id: 'hx', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] }],
    favorites: [{ series_id: 'fav1', episode_count: 6 }, { series_id: 'fav2', episode_count: 6 }],
    details: { fav1: { tags: ['古装'] }, fav2: { tags: ['古装'] } }
  });
  await state.enterFeed();
  await flush();
  // 首屏池同分洗牌（顺序不定），先钉住集合与当时的实际序列
  assert.deepEqual(sortedIds(state), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  const shown = feedIds(state);
  state.setFeedIndex(3);
  await flush();
  await flush();
  // 第 4 页新批次：z1（古装，画像权重 6）在批内排到 z2 前面，但整批只接在已展示序列尾部，
  // 已展示的前 6 部顺序逐位不动（续页不重洗）
  const ids = feedIds(state);
  assert.deepEqual(ids.slice(0, 6), shown);
  assert.deepEqual(ids.slice(6), ['z1', 'z2']);
});

test('personalized ranking: a drama proven finished by its detail is dropped at activation time', async () => {
  const { state } = tasteClient({
    catalog: { results: [dramaRow('w1', []), dramaRow('w2', []), dramaRow('w3', [])], hasMore: false },
    history: [
      { series_id: 'hx1', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] },
      { series_id: 'hx2', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] },
      { series_id: 'hx3', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] }
    ],
    favorites: [],
    details: {
      w1: {
        series_id: 'w1', series_title: 'w1', cover: '', total: 2, intro: '', is_favorite: false,
        episodes: [{ vid: 'w1a', vid_index: 1 }, { vid: 'w1b', vid_index: 2 }],
        saved_progress: { episode_index: 2, position_sec: 100, watched_indexes: [1, 2] }
      }
    }
  });
  await state.enterFeed();
  await flush();
  await flush();
  // w1 历史里没有总集数判不出来，详情坐实全集看完 → 激活时剔除。
  // 1.2.1 起首屏顺序经洗牌，w1 不一定在第 0 位：若还没被剔除，显式切到它触发激活剔除
  if (feedIds(state).includes('w1')) {
    state.setFeedIndex(feedIds(state).indexOf('w1'));
    await flush();
    await flush();
  }
  assert.deepEqual(sortedIds(state), ['w2', 'w3']);
  assert.notEqual(state.currentFeedItem.value.series_id, 'w1');
});

// ---------- 1.2.1 每次启动洗一次牌 ----------

test('shuffle: in-progress dramas are boosted but no longer pinned — first item varies across launches', async () => {
  // 1.2.4：删掉旧口径的追一半硬置顶块（+10000 稳定置顶导致同一部天天排第一）。
  // p2/p1 各得 +5 加分（权重 10/7，对 hot 5、n* 1），仍明显倾向靠前，但首部每天会变。
  // 40 次启动统计：首部至少出现 3 个不同值、追一半的在前 3 名里占比 ≥ 70%、
  // 没有一部独占首部超过 60%。
  const build = seed => tasteClient({
    catalog: {
      results: [
        dramaRow('n1', []), dramaRow('p1', ['都市'], 10), dramaRow('n2', ['悬疑']),
        dramaRow('hot', ['古装']), dramaRow('p2', ['古装'], 10), dramaRow('n3', [])
      ],
      hasMore: false
    },
    history: [
      { series_id: 'p1', episode_index: 2, position_sec: 100, duration_sec: 600, watched_indexes: [1] },
      { series_id: 'p2', episode_index: 2, position_sec: 100, duration_sec: 600, watched_indexes: [1] },
      { series_id: 'hx', episode_index: 1, position_sec: 10, duration_sec: 500, watched_indexes: [1] }
    ],
    favorites: [{ series_id: 'fav1', episode_count: 6 }],
    details: { fav1: { tags: ['古装'] } }
  }, { Math: seededMath(seed) });
  const trials = 40;
  const firsts = [];
  let pinnedTop3 = 0;
  for (let seed = 1; seed <= trials; seed++) {
    const { state } = build(seed);
    await state.enterFeed();
    await flush();
    const ids = feedIds(state);
    assert.equal(new Set(ids).size, 6, `seed ${seed}: no loss, no duplication`);
    firsts.push(ids[0]);
    if (ids.slice(0, 3).includes('p1') || ids.slice(0, 3).includes('p2')) pinnedTop3++;
  }
  const distinctFirsts = [...new Set(firsts)];
  const firstCounts = {};
  for (const f of firsts) firstCounts[f] = (firstCounts[f] || 0) + 1;
  const maxShare = Math.max(...Object.values(firstCounts)) / trials;
  assert.ok(distinctFirsts.length >= 3, `first varies across launches: ${distinctFirsts.join(',')} in ${trials} launches`);
  assert.ok(pinnedTop3 / trials >= 0.7, `in-progress in top-3 in ${pinnedTop3}/${trials} launches`);
  assert.ok(maxShare <= 0.6, `no single drama dominates the first slot (max share ${maxShare})`);
});

test('shuffle: same seed reproduces the launch order, different seeds reshuffle', async () => {
  const rows = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8'].map(id => dramaRow(id, []));
  const build = seed => tasteClient({
    catalog: { results: rows, hasMore: false },
    history: [
      { series_id: 'hx1', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] },
      { series_id: 'hx2', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] },
      { series_id: 'hx3', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] }
    ],
    favorites: []
  }, { Math: seededMath(seed) });
  const orderOf = async seed => {
    const { state } = build(seed);
    await state.enterFeed();
    await flush();
    return feedIds(state);
  };
  const a = await orderOf(7);
  const b = await orderOf(7);
  const c = await orderOf(8);
  assert.deepEqual(b, a, 'same seed → same order (test harness is deterministic)');
  assert.notDeepEqual(c, a, 'different seed → different order');
  assert.deepEqual([...a].sort(), [...rows.map(r => r.series_id)].sort(), 'order is a permutation of the pool');
});

test('shuffle: taste weight still biases the weighted draw toward the front', async () => {
  // heavy 的口味分 = 收藏 3 × 10 条历史同标签叠满：用 4 个收藏各带「武侠」把权重顶到 12+，
  // 其余 5 部无标签（权重基数 1）。Efraimidis–Spirakis 下 heavy 居首概率 ≈ 13/(13+5) ≈ 0.72
  const build = seed => tasteClient({
    catalog: {
      results: [dramaRow('heavy', ['武侠']), dramaRow('z1', []), dramaRow('z2', []), dramaRow('z3', []), dramaRow('z4', []), dramaRow('z5', [])],
      hasMore: false
    },
    history: [{ series_id: 'hx', episode_index: 1, position_sec: 5, duration_sec: 500, watched_indexes: [1] }],
    favorites: [1, 2, 3, 4].map(i => ({ series_id: `fv${i}`, episode_count: 6 })),
    details: Object.fromEntries([1, 2, 3, 4].map(i => [`fv${i}`, { tags: ['武侠'] }]))
  }, { Math: seededMath(seed) });
  let firstCount = 0;
  const trials = 40;
  for (let seed = 1; seed <= trials; seed++) {
    const { state } = build(seed);
    await state.enterFeed();
    await flush();
    if (feedIds(state)[0] === 'heavy') firstCount++;
  }
  assert.ok(firstCount >= 20, `heavy taste item leads in ${firstCount}/${trials} launches (uniform would be ~${Math.round(trials / 6)})`);
});

test('shuffle: cold start is a pure shuffle of the hot pool and varies by launch', async () => {
  const rows = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id => dramaRow(id, []));
  const build = seed => tasteClient({
    catalog: { results: rows, hasMore: false },
    history: [],
    favorites: []
  }, { Math: seededMath(seed) });
  const orderOf = async seed => {
    const { state } = build(seed);
    await state.enterFeed();
    await flush();
    return feedIds(state);
  };
  const a = await orderOf(11);
  const b = await orderOf(12);
  assert.deepEqual([...a].sort(), rows.map(r => r.series_id), 'cold pool kept whole');
  assert.notDeepEqual(b, a, 'each cold launch shuffles anew');
});

test('shuffle: switching streams and back never reshuffles a cached pool', async () => {
  const { state } = kindClient({
    'comic-drama': { 1: ['c1', 'c2', 'c3', 'c4'] },
    'ai-drama': { 1: ['a1', 'a2'] },
    'real-drama': { 1: ['r1', 'r2', 'r3'] }
  }, { Math: seededMath(99) });
  await state.enterFeed();
  await flush();
  const comicOrder = feedIds(state);
  assert.equal(comicOrder.length, 6);
  await state.enterFeed('real');
  await flush();
  const realOrder = feedIds(state);
  assert.deepEqual([...realOrder].sort(), ['r1', 'r2', 'r3']);
  await state.enterFeed('comic');
  await flush();
  assert.deepEqual(feedIds(state), comicOrder, 'comic pool returns exactly as first shuffled');
  await state.enterFeed('real');
  await flush();
  assert.deepEqual(feedIds(state), realOrder, 'real pool also keeps its first shuffle');
});

// ---------- 1.2.1 推荐流「划过不记」：看够两集才写历史 ----------

// 捕获 /api/progress 的写入（其余请求穿透到 feedClient 默认 mock）
function progressCapture() {
  const posts = [];
  const extraFetch = async (url, options) => {
    if (url === '/api/progress') { posts.push(JSON.parse(options.body)); return response({}); }
    return null;
  };
  return { posts, extraFetch };
}

test('history gate: skimming a single episode in the feed writes no history at all', async () => {
  const { posts, extraFetch } = progressCapture();
  const { state } = feedClient(extraFetch, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0]; // s1（共 2 集）
  assert.equal(first.series_id, 's1');
  state.onFeedPlay(first);   // 播第 1 集
  state.onFeedPause(first);  // 暂停落盘 → 被门槛拦下
  state.setFeedIndex(1);     // 划走，切滑块落盘 → 拦下
  await flush();
  state.exitFeed();          // 退出推荐落盘 → 拦下
  assert.deepEqual(posts, [], 'a skimmed drama leaves no history record');
});

test('history gate: reaching a second distinct episode starts recording from then on', async () => {
  const { posts, extraFetch } = progressCapture();
  const { state } = feedClient(extraFetch, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0]; // s1: a1/a2 两集
  state.onFeedPlay(first);                 // 第 1 集起播
  state.onFeedPause(first);
  assert.equal(posts.length, 0, 'still gated after episode 1 alone');
  assert.equal(state.advanceFeedEpisode(first), true, 'auto-advance into episode 2');
  assert.equal(posts.length, 0, 'the pre-advance save is gated too');
  state.onFeedPlay(first);                 // 第 2 集（不同集号）起播 → 达标
  assert.equal(posts.length, 1, 'first history record lands when episode 2 starts');
  assert.equal(posts[0].series_id, 's1');
  assert.equal(posts[0].episode_index, 2);
  assert.deepEqual(posts[0].watched_indexes, [1, 2]);
  state.onFeedPause(first);                // 达标后照常持续更新进度
  assert.equal(posts.length, 2);
});

test('history gate: replaying the same episode does not count toward the threshold', async () => {
  const { posts, extraFetch } = progressCapture();
  const { state } = feedClient(extraFetch, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0];
  state.onFeedPlay(first);   // 第 1 集
  state.onFeedPause(first);
  state.onFeedPlay(first);   // 同集重播：不凑数
  state.onFeedPause(first);
  state.setFeedIndex(1);
  await flush();
  assert.deepEqual(posts, [], 'same-episode replays never arm the gate');
});

test('history gate: episodes accumulate across separate landings on the same drama', async () => {
  const { posts, extraFetch } = progressCapture();
  const { state } = feedClient(extraFetch, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const first = state.feedItems.value[0]; // s1
  state.onFeedPlay(first);                 // 第一次落地：播第 1 集
  state.setFeedIndex(1);                   // 划走（不记）
  await flush();
  assert.equal(posts.length, 0);
  state.setFeedIndex(0);                   // 划回来
  await flush();
  assert.equal(state.advanceFeedEpisode(first), true);
  state.onFeedPlay(first);                 // 第二次落地播到第 2 集 → 累计达标
  assert.equal(posts.length, 1);
  assert.equal(posts[0].series_id, 's1');
});

test('history gate: a drama with existing history keeps recording from its first feed episode', async () => {
  const { posts, extraFetch } = progressCapture();
  const { state } = feedClient(extraFetch, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  const third = state.feedItems.value[2]; // s3 自带 saved_progress（本就有历史记录）
  assert.equal(third.series_id, 's3');
  await state.ensureFeedDetail(third);
  state.onFeedPlay(third);                 // 本次打开只播了 1 集
  state.onFeedPause(third);
  assert.ok(posts.some(p => p.series_id === 's3'), 'resumed dramas are not subject to the gate');
});

test('history gate: the theater path still records immediately', async () => {
  const saved = [];
  const detail = {
    series_id: 't1', series_title: '剧场剧', cover: '', total: 2, intro: '', is_favorite: false,
    episodes: [{ vid: 't1a', vid_index: 1 }, { vid: 't1b', vid_index: 2 }],
    saved_progress: null
  };
  const state = client(async (url, options) => {
    if (url === '/api/progress') { saved.push(JSON.parse(options.body)); return response({}); }
    return response(detail);
  });
  await state.openTheater({ series_id: 't1', series_title: '剧场剧', cover: '' });
  state.videoEl.value = { duration: 100, currentTime: 10, buffered: { length: 0 }, paused: true, pause() {}, play() { return Promise.resolve(); } };
  state.onLoadedMetadata();
  state.onTimeUpdate();
  state.switchEpisode({ vid_index: 2 }); // 切集即落盘，剧场口径没有两集门槛
  assert.equal(saved.length, 1);
  assert.equal(saved[0].series_id, 't1');
});

test('index.html drops every 剧星榜 entry while keeping the other tabs and the shared actor profile', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf8');
  assert.ok(!html.includes('剧星榜'), 'no 剧星榜 copy or entry left in the UI');
  assert.ok(!html.includes("switchTab('actors')"), 'nav no longer routes to the actors ranking tab');
  assert.ok(!html.includes('actor-ranking-container'), 'ranking view removed');
  assert.ok(!html.includes('actor-filter-bar'), 'ranking gender filter removed with the view');
  // 其他分类与入口不受影响
  for (const label of ['🔥 热门榜单', '🎞️ 漫剧推荐', '🎥 真人剧推荐', '🎭 真人短剧', '🎨 精品漫剧', '🤖 AI 短剧', '🕒 观影历史', '⭐ 我的收藏']) {
    assert.ok(html.includes(label), `nav keeps ${label}`);
  }
  // test5：推荐拆成两个流并排在导航最前——漫剧推荐第一、真人剧推荐第二，都在热门榜单之前；
  // 原来的单一「📱 推荐」入口取消，其余相对顺序不变
  assert.ok(!html.includes('📱 推荐'), 'the single combined 推荐 entry is gone');
  assert.ok(html.indexOf('🎞️ 漫剧推荐') > -1 && html.indexOf('🎞️ 漫剧推荐') < html.indexOf('🎥 真人剧推荐'), '漫剧推荐 is the first nav entry');
  assert.ok(html.indexOf('🎥 真人剧推荐') < html.indexOf('🔥 热门榜单'), '真人剧推荐 is second, before 热门榜单');
  assert.ok(html.indexOf('🔥 热门榜单') < html.indexOf('🎭 真人短剧'), 'remaining nav order unchanged');
  // 分类浏览区那颗「🏆 排行榜」是浏览筛选片，不是已取消的剧星榜，不许误伤
  assert.ok(html.includes('🏆 排行榜'), 'category ranking filter chip stays');
  assert.ok(html.includes('setRankMode(true)'), 'ranking filter still wired');
  // 共用的演员主页保留：弹窗本体 + 剧集详情演员表入口都还在
  assert.ok(html.includes('actor-modal'), 'shared actor profile modal kept');
  assert.ok(html.includes('openActorFromDrama'), 'cast-list entry into the actor profile kept');
});

test('index.html and app.css carry the renamed feed below the resident header with retired fill layers and a split cover placeholder', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf8');
  assert.ok(html.includes('@click="enterFeed(\'comic\')"'), 'nav exposes the 漫剧推荐 entry');
  assert.ok(html.includes('@click="enterFeed(\'real\')"'), 'nav exposes the 真人剧推荐 entry');
  assert.ok(html.includes('🎞️ 漫剧推荐') && html.includes('🎥 真人剧推荐'), 'both feed entries carry their full names');
  assert.ok(!html.includes('刷剧'), 'no 刷剧 copy left in the UI');
  // 1.2.0 转正删减：左上角流名徽标、右上角全屏/退出按钮按 Rui 要求摘除（三者缺席）；
  // 离开推荐靠顶栏导航与 Esc，全屏靠 F 键/双击——行为函数留在 app.js，模板不再有按钮
  assert.ok(!html.includes('feed-kind-badge'), 'stage corner feed-kind badge removed for 1.2.0');
  assert.ok(!html.includes('feed-top-actions'), 'top-right feed action buttons removed for 1.2.0');
  assert.ok(!html.includes('feed-exit-btn'), 'feed fullscreen/exit buttons removed for 1.2.0');
  assert.ok(!html.includes('退出{{ feedKindLabel }}'), 'exit button naming the current feed removed for 1.2.0');
  assert.ok(html.includes('viewMode === \'feed\''), 'feed view must be gated on viewMode');
  // test7 退役：帧背景两层（封面虚化 + 帧采样画布）与诊断行不再渲染——横屏 cover 无留白、
  // 竖屏纯色深底不填充；滑块只以 feedLayout 标记方向，供占位层 cover 规则命中
  assert.ok(!html.includes('feed-bg-img'), 'cover blur backdrop layer retired from the template');
  assert.ok(!html.includes('feed-frame-bg'), 'frame-sampled ambient layer retired from the template');
  assert.ok(!html.includes('feed-diag'), 'frame-bg diag line retired from the template');
  assert.ok(html.includes("item.feedLayout === 'cover'"), 'slides flag the landscape cover layout');
  // test4：无滚动容器——舞台 + transform 位移切换，滚轮走 onFeedWheel
  assert.ok(html.includes('feed-stage'), 'feed transform stage present');
  assert.ok(!html.includes('feed-scroll'), 'scroll container removed');
  assert.ok(html.includes('@wheel="onFeedWheel"'), 'wheel input wired to the transition state machine');
  assert.ok(html.includes('feedSlideStyle'), 'slide positions come from the transform helper');
  assert.ok(html.includes('feed-cover-ph'), 'cover placeholder layer present');
  assert.ok(html.includes('feedVideoRefFor'), 'slides register their video elements through the stable per-item ref');
  assert.ok(!html.includes('toggleFeedFullscreen'), 'fullscreen button removed from the template (F key/dblclick in app.js keep the behavior)');
  assert.ok(html.includes('onFeedVideoClick'), 'video click/dblclick handler wired');
  assert.ok(html.includes('openTheaterFromFeed'), 'slides can jump to the theater');
  assert.ok(html.includes('toggleFeedFav'), 'slides can favorite in place');
  assert.ok(html.includes('feed-flash-icon'), 'pause/resume flash icon layer present');
  const css = fs.readFileSync(path.resolve(__dirname, '../../src/client/css/app.css'), 'utf8');
  assert.ok(css.includes('.feed-view'), 'feed view styles present');
  // test3：顶栏常驻——推荐只占横线以下的内容区（top 60px 起），不再全窗覆盖导航
  assert.ok(/\.feed-view\s*\{[^}]*top:\s*60px/.test(css), 'feed view starts below the resident header');
  assert.ok(/\.feed-view\s*\{[^}]*height:\s*calc\(100vh - 60px\)/.test(css), 'feed view fills the content area under the header');
  assert.ok(!/\.feed-view\s*\{[^}]*inset:\s*0/.test(css), 'feed view must not cover the header anymore');
  // test4：切换机制换成 transform 位移——不许再有任何 scroll-snap / 滚动容器样式残留
  assert.ok(!css.includes('scroll-snap'), 'no scroll-snap styles left');
  assert.ok(/\.feed-stage\s*\{[^}]*overflow:\s*hidden/.test(css), 'stage clips the stacked slides (no scrollbar possible)');
  assert.ok(/\.feed-slide\s*\{[^}]*position:\s*absolute/.test(css), 'slides are absolutely stacked in the stage');
  assert.ok(/\.feed-slide\s*\{[^}]*will-change:\s*transform/.test(css), 'slides are compositor-isolated for the transform animation');
  // 底部排版：操作提示在左上角，简介与提示不再同角重叠；
  // 1.2.0 转正删减后徽标已摘，提示回到左上角第一行，三者的样式一并缺席
  assert.ok(/\.feed-nav-hint\s*\{[^}]*top:\s*14px/.test(css), 'nav hint back on the top-left first line after the badge removal');
  assert.ok(!css.includes('.feed-kind-badge'), 'feed-kind badge styles removed for 1.2.0');
  assert.ok(!css.includes('.feed-top-actions'), 'feed top actions styles removed for 1.2.0');
  assert.ok(!css.includes('.feed-exit-btn'), 'feed exit button styles removed for 1.2.0');
  assert.ok(/\.feed-intro\s*\{[^}]*-webkit-line-clamp:\s*2/.test(css), 'intro clamped to two lines');
  // test7 退役：三套填充层样式摘除；横屏占位 cover 规则在场（仅 .is-cover 滑块命中）
  assert.ok(!css.includes('.feed-bg-img'), 'cover blur backdrop styles retired');
  assert.ok(!css.includes('.feed-frame-bg'), 'frame backdrop styles retired');
  assert.ok(!css.includes('.feed-diag'), 'diag line styles retired');
  assert.ok(/\.feed-slide\.is-cover \.feed-cover-ph\s*\{[^}]*object-fit:\s*cover/.test(css), 'landscape placeholder fills the slide (cover)');
  const js = fs.readFileSync(path.resolve(__dirname, '../../src/client/js/app.js'), 'utf8');
  assert.ok(js.includes('Math.max(sw / vw, sh / vh)'), 'landscape layout takes the cover scale');
  assert.ok(js.includes('Math.min(sw / vw, sh / vh)'), 'portrait layout keeps the contain scale');
  // test5：两个流的目录来源写死在 FEED_KIND_DEFS，feed 不再取热门榜
  assert.ok(js.includes("'comic-drama', 'ai-drama'"), 'comic feed merges the comic and AI catalogs');
  assert.ok(js.includes("'real-drama'"), 'real feed uses the real-drama catalog');
  assert.ok(!js.includes('/api/catalog?category=hot-drama'), 'feed no longer reads the hot chart');
  assert.ok(!js.includes('startFeedBgSampler();'), 'frame sampler is never started (retired in test7; code kept dormant)');
  // 1.2.0 删按钮不删行为：全屏（F/双击）与退出（Esc）的处理函数仍在 app.js 里接线
  assert.ok(js.includes('function toggleFeedFullscreen()'), 'fullscreen toggle behavior kept in app.js after the button removal');
  assert.ok(js.includes('function exitFeed()'), 'exit behavior kept in app.js after the button removal');
  assert.ok(/\.feed-video\s*\{[^}]*object-fit:\s*contain/.test(css), 'foreground video keeps contain inside its laid-out box');
});

// 1.2.4：推荐流视频盖住顶栏菜单——.feed-view 的 z-index（200）高过顶栏（100），
// 顶栏里的汉堡下拉菜单与搜索历史活在顶栏的层叠上下文里，向下展开时落在视频底下、点不到。
// 修法：feed-view 降到 90，与剧场视图（.theater-view）同口径，顶栏仍在视频之上，
// toast（300）与各弹窗（100/105/2000）不受影响。
test('feed view sits below the resident header so header dropdowns stay clickable over the video', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../../src/client/css/app.css'), 'utf8');
  const zOf = sel => {
    const m = css.match(new RegExp(sel.replace('.', '\\.') + '\\s*\\{[^}]*z-index:\\s*(\\d+)'));
    return m ? Number(m[1]) : null;
  };
  assert.equal(zOf('.feed-view'), 90, 'feed view matches the theater view stacking (90)');
  assert.equal(zOf('.app-header'), 100, 'header keeps its stacking (100)');
  assert.ok(zOf('.app-header') > zOf('.feed-view'), 'header must sit above the feed view or its dropdowns render under the video');
  assert.equal(zOf('.theater-view'), 90, 'theater view unchanged at 90');
});

test('feed pause survives a Vue ref re-entry: re-registering the same element never replays it', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  let playCalls = 0;
  const fakeVideo = {
    paused: true, currentTime: 0,
    play: async () => { playCalls++; fakeVideo.paused = false; },
    pause: () => { fakeVideo.paused = true; }
  };
  // ref 回调按 item 稳定：同一 item 两次取到的必须是同一个函数，Vue 才不会因身份变化重入
  assert.equal(state.feedVideoRefFor(item), state.feedVideoRefFor(item), 'ref callback is stable per item');
  // 首次真挂载：当前剧处于暂停态 → 自动起播一次（原有行为不变）
  state.registerFeedVideo(item, fakeVideo);
  assert.equal(playCalls, 1, 'genuine mount autoplays once');
  assert.equal(fakeVideo.paused, false);
  // 用户暂停（单击/空格都走 toggleFeedPlay）+ ⏸ 闪现
  state.toggleFeedPlay(item);
  assert.equal(fakeVideo.paused, true, 'toggle pauses the video');
  assert.equal(state.feedFlash.value.icon, 'pause', 'pause flash icon shows');
  // 暂停引起的重渲染若再次触发 ref 回调（同一元素）：绝不许把暂停撤销（test2 真因）
  state.registerFeedVideo(item, fakeVideo);
  assert.equal(playCalls, 1, 'ref re-entry with the same element must not replay');
  assert.equal(fakeVideo.paused, true, 'video stays paused after ref re-entry');
  // 再按一次恢复播放 + ▶ 闪现
  state.toggleFeedPlay(item);
  assert.equal(fakeVideo.paused, false, 'second toggle resumes');
  assert.equal(state.feedFlash.value.icon, 'play', 'resume flash icon shows');
});

test('feed backdrop uses the CDN 48px shrink variant and falls back to the full cover on error', () => {
  const { state } = feedClient();
  const item = { cover: 'https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image', bgTinyFailed: false };
  assert.equal(state.feedBgSrc(item), 'https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:48:0.image', 'shrink width swapped to 48');
  // 小图报错 → 回退原图，之后一直用原图（不落占位图，背景不能空）
  state.onFeedBgError(item, { target: {} });
  assert.equal(item.bgTinyFailed, true, 'tiny failure is latched');
  assert.equal(state.feedBgSrc(item), item.cover, 'falls back to the full cover');
  // 无 tplv 模板参数的封面：直接用原图
  const plain = { cover: 'https://example.com/cover.jpg', bgTinyFailed: false };
  assert.equal(state.feedBgSrc(plain), 'https://example.com/cover.jpg');
});

// ---------- 1.2.0-test5 推荐拆流（漫剧优先） ----------

// 按分类给不同目录结果的 mock：extraFetch 拦截全部 /api/catalog，按 category+page 回数据
function kindClient(pagesByCategory, overrides) {
  return feedClient(async url => {
    if (!url.startsWith('/api/catalog')) return null;
    const q = new URLSearchParams(url.split('?')[1]);
    const cat = q.get('category');
    const page = Number(q.get('page')) || 1;
    const ids = ((pagesByCategory[cat] || {})[page]) || [];
    return response({
      results: ids.map(id => ({ series_id: id, series_title: id, cover: `cover-${id}`, episode_count: 2 })),
      hasMore: false
    });
  }, overrides);
}

test('comic feed merges the comic and AI catalogs by alternating picks, deduped by series', async () => {
  const { state, requests } = kindClient({
    'comic-drama': { 1: ['c1', 'c2', 'shared'] },
    'ai-drama': { 1: ['a1', 'shared', 'a2'] }
  }, { Math: identityMath() }); // 本用例只验合并/去重口径，洗牌以恒等随机冻结
  await state.enterFeed();
  await flush();
  assert.equal(state.feedKind.value, 'comic');
  // 交替合并 c,a,c,a…：shared 在漫剧侧先到，AI 侧的同名被去重，两类都不会被挤没
  assert.deepEqual(feedIds(state), ['c1', 'a1', 'c2', 'shared', 'a2']);
  assert.ok(requests.some(u => u === '/api/catalog?category=comic-drama&page=1'));
  assert.ok(requests.some(u => u === '/api/catalog?category=ai-drama&page=1'));
  assert.ok(!requests.some(u => u.includes('category=real-drama')), 'real catalog untouched by the comic feed');
});

test('real feed draws only from the real-drama catalog', async () => {
  const { state, requests } = kindClient({
    'real-drama': { 1: ['r1', 'r2'] },
    'comic-drama': { 1: ['WRONG-COMIC'] },
    'ai-drama': { 1: ['WRONG-AI'] }
  }, { Math: identityMath() });
  await state.enterFeed('real');
  await flush();
  assert.equal(state.feedKind.value, 'real');
  assert.equal(state.feedKindLabel.value, '真人剧推荐');
  assert.deepEqual(feedIds(state), ['r1', 'r2']);
  assert.ok(requests.some(u => u === '/api/catalog?category=real-drama&page=1'));
  assert.ok(!requests.some(u => u.includes('comic-drama') || u.includes('ai-drama')), 'comic catalogs untouched by the real feed');
});

test('switching feeds resets the landing to item 1 and reuses the cached pool on the way back', async () => {
  const { state, requests } = kindClient({
    'comic-drama': { 1: ['c1', 'c2'] },
    'ai-drama': { 1: ['a1'] },
    'real-drama': { 1: ['r1', 'r2'] }
  }, { Math: identityMath() });
  await state.enterFeed();
  await flush();
  assert.deepEqual(feedIds(state), ['c1', 'a1', 'c2']);
  state.setFeedIndex(2);
  assert.equal(state.feedIndex.value, 2);
  const comicRequests = () => requests.filter(u => u.includes('comic-drama') || u.includes('ai-drama')).length;
  const before = comicRequests();

  await state.enterFeed('real');
  await flush();
  assert.equal(state.feedKind.value, 'real');
  assert.equal(state.feedKindLabel.value, '真人剧推荐');
  assert.equal(state.feedIndex.value, 0, 'landing resets to the first item of the new feed');
  assert.equal(state.feedVisualIndex.value, 0, 'visual position resets with the landing');
  assert.deepEqual(feedIds(state), ['r1', 'r2']);
  assert.ok(state.feedItems.value[0].detail, 'first item of the new feed is activated for autoplay');

  await state.enterFeed('comic');
  await flush();
  assert.equal(state.feedKind.value, 'comic');
  assert.equal(state.feedIndex.value, 0, 'switching back also lands on the first item');
  assert.deepEqual(feedIds(state), ['c1', 'a1', 'c2'], 'cached comic pool restored as-is');
  assert.equal(comicRequests(), before, 'returning to a cached pool refetches nothing');
});

// ---------- 1.2.0-test5 帧背景采样 ----------

test('frame background sampler draws the playing frame into the tiny canvas and latches ready', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1]; // 非当前剧：注册不触发自动起播，纯测采样路径
  const draws = [];
  const fakeVideo = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  const fakeCanvas = { width: 96, height: 54, getContext: () => ({ drawImage: (...args) => draws.push(args) }) };
  state.registerFeedVideo(item, fakeVideo);
  state.feedCanvasRefFor(item)(fakeCanvas);
  assert.equal(state.drawFeedFrameBg(item), true);
  assert.equal(item.frameBgReady, true, 'first successful draw latches the ambient layer ready');
  assert.equal(draws.length, 1);
  assert.equal(draws[0][0], fakeVideo, 'the sampled source is the video element itself');
  assert.deepEqual(draws[0].slice(1), [0, 0, 96, 54], 'frame is stretched over the whole tiny canvas');
});

test('frame background sampler waits for real frames and falls back to the cover on draw errors', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const coldVideo = { readyState: 0, videoWidth: 0, videoHeight: 0, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  const okCanvas = { width: 96, height: 54, getContext: () => ({ drawImage: () => {} }) };
  state.registerFeedVideo(item, coldVideo);
  state.feedCanvasRefFor(item)(okCanvas);
  assert.equal(state.drawFeedFrameBg(item), false, 'no frames yet: nothing drawn, cover backdrop stays');
  assert.equal(item.frameBgReady, false);
  assert.equal(item.frameBgFailed, false, 'not-ready is not a failure');

  const hotVideo = { readyState: 2, videoWidth: 720, videoHeight: 1280, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  const badCanvas = { width: 96, height: 54, getContext: () => ({ drawImage: () => { throw new Error('tainted'); } }) };
  state.registerFeedVideo(item, hotVideo);
  state.feedCanvasRefFor(item)(badCanvas);
  assert.equal(state.drawFeedFrameBg(item), false);
  assert.equal(item.frameBgFailed, true, 'a draw failure latches the cover fallback');
  assert.equal(item.frameBgReady, false);
  assert.equal(state.drawFeedFrameBg(item), false, 'failed items are never sampled again');
});

test('frame background tick samples only the playing current slide', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  const draws = [];
  const fakeVideo = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  const fakeCanvas = { width: 96, height: 54, getContext: () => ({ drawImage: (...a) => draws.push(a) }) };
  state.registerFeedVideo(item, fakeVideo);
  state.feedCanvasRefFor(item)(fakeCanvas);
  state.tickFeedFrameBg();
  assert.equal(draws.length, 1, 'playing current slide is sampled');
  fakeVideo.paused = true;
  state.tickFeedFrameBg();
  assert.equal(draws.length, 1, 'paused: sampling stops, the last frame stays as the backdrop');
});

// ---------- 1.2.0-test6 帧背景像素自检 / 视频元素矩形 / 诊断行 ----------

// 96×54 画布的像素源：fill 为 [r,g,b] 时整幅同色
function pixelCanvas(r, g, b) {
  const data = new Uint8ClampedArray(96 * 54 * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255; }
  return { width: 96, height: 54, getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data }) }) };
}

test('frame sampler verifies pixels: healthy frames count up and record a mean', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const video = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  state.registerFeedVideo(item, video);
  state.feedCanvasRefFor(item)(pixelCanvas(207, 59, 48));
  for (let i = 0; i < 40; i++) { video.currentTime += 0.1; assert.equal(state.drawFeedFrameBg(item), true); }
  assert.equal(item.frameBgSamples, 40, 'every verified draw is counted');
  assert.equal(item.frameBgMean, 105, 'mean of (207,59,48) ≈ 105');
  assert.equal(item.frameBgFailed, false, 'healthy frames never latch the fallback');
  assert.equal(item.frameBgReady, true);
});

test('frame sampler detects a permanently black capture and falls back to the cover', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const video = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {}, load() {} };
  state.registerFeedVideo(item, video);
  state.feedCanvasRefFor(item)(pixelCanvas(0, 0, 0));
  for (let i = 0; i < 29; i++) { video.currentTime += 0.1; state.drawFeedFrameBg(item); }
  assert.equal(item.frameBgFailed, false, 'short black runs (fade-in) do not latch yet');
  video.currentTime += 0.1;
  assert.equal(state.drawFeedFrameBg(item), false, 'the 30th consecutive black sample trips the latch');
  assert.equal(item.frameBgFailed, true);
  assert.equal(item.frameBgFailReason, '黑帧', 'failure reason names the black capture');
  assert.equal(item.frameBgReady, false, 'the black canvas must not stay visible over the cover');
  assert.equal(state.feedBgSrc(item), item.cover, 'fallback backdrop is the full cover, not the tiny variant');
  // 流重建后状态清零：捕获特性跟流走，一次返黑不许毒死后续的流
  state.resetFeedFrameBg(item);
  assert.equal(item.frameBgFailed, false);
  assert.equal(item.frameBgSamples, 0);
});

test('black frames without playback progress never latch (still image is not a capture failure)', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const video = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 5, play: async () => {}, pause() {} };
  state.registerFeedVideo(item, video);
  state.feedCanvasRefFor(item)(pixelCanvas(0, 0, 0));
  for (let i = 0; i < 45; i++) state.drawFeedFrameBg(item); // currentTime 不动：时间没前进
  assert.equal(item.frameBgFailed, false, 'no time progress → no black-capture verdict');
});

test('dark-but-alive frames stay below the black floor check and never latch', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const video = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  state.registerFeedVideo(item, video);
  state.feedCanvasRefFor(item)(pixelCanvas(30, 25, 20)); // 夜景暗场：均值 25，远高于近黑线
  for (let i = 0; i < 45; i++) { video.currentTime += 0.1; state.drawFeedFrameBg(item); }
  assert.equal(item.frameBgFailed, false, 'a genuinely dark scene is content, not a capture failure');
  assert.equal(item.frameBgBlackStreak, 0);
});

test('unreadable canvas pixels keep the backdrop and only disable verification', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const video = { readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0, play: async () => {}, pause() {} };
  const tainted = { width: 96, height: 54, getContext: () => ({ drawImage: () => {}, getImageData: () => { throw new Error('tainted'); } }) };
  state.registerFeedVideo(item, video);
  state.feedCanvasRefFor(item)(tainted);
  assert.equal(state.drawFeedFrameBg(item), true, 'draw still succeeds');
  assert.equal(item.frameBgReady, true, 'backdrop stays live');
  assert.equal(item.frameBgFailed, false, 'unreadable pixels are not a failure');
  assert.equal(item.frameBgVerifyOff, true, 'verification switches itself off');
});

test('layoutFeedVideo splits by orientation: landscape covers the stage, portrait and square stay contain', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[1];
  const style = { removeProperty(k) { delete this[k]; } };
  const video = {
    readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false, currentTime: 0,
    style, parentElement: { clientWidth: 1000, clientHeight: 800 },
    play: async () => {}, pause() {}
  };
  state.registerFeedVideo(item, video); // readyState≥1：注册即布局
  // test7 横屏 16:9 进 1000×800 舞台：cover 矩形——高贴满 800、宽放大到 1422 居中溢出
  // （左右各裁 211），元素盒全覆盖舞台，上下带从根上不存在
  assert.equal(style.width, '1422px');
  assert.equal(style.height, '800px');
  assert.equal(style.left, '-211px');
  assert.equal(style.top, '0px');
  assert.equal(item.feedLayout, 'cover');
  assert.ok(parseInt(style.left) <= 0 && parseInt(style.top) <= 0 &&
    parseInt(style.left) + parseInt(style.width) >= 1000 &&
    parseInt(style.top) + parseInt(style.height) >= 800, 'cover rect covers the whole stage');
  // 竖屏 9:16：test6 contain 口径不变——高贴满、宽 450、左右各留 275px（纯色深底，不填充）
  video.videoWidth = 720; video.videoHeight = 1280;
  state.layoutFeedVideo(item);
  assert.equal(style.width, '450px');
  assert.equal(style.height, '800px');
  assert.equal(style.left, '275px');
  assert.equal(style.top, '0px');
  assert.equal(item.feedLayout, 'contain');
  // 方形 1:1 是边界：vw == vh 归 contain——800×800 居中，左右各留 100px
  video.videoWidth = 720; video.videoHeight = 720;
  state.layoutFeedVideo(item);
  assert.equal(style.width, '800px');
  assert.equal(style.height, '800px');
  assert.equal(style.left, '100px');
  assert.equal(style.top, '0px');
  assert.equal(item.feedLayout, 'contain', 'square videos take the contain branch');
});

test('frame diag line reports waiting / sampling / fallback and only shows on test builds', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  state.appVersion.value = '1.2.0-test6';
  assert.equal(state.feedDiagVisible.value, true, 'test builds show the diag line');
  assert.equal(state.feedDiagText.value, '帧背景 等待首帧');
  item.frameBgSamples = 12; item.frameBgMean = 88;
  assert.equal(state.feedDiagText.value, '帧背景 采样中 · 12帧 · 均值88');
  item.frameBgFailed = true; item.frameBgFailReason = '黑帧';
  assert.equal(state.feedDiagText.value, '帧背景 已回退封面 · 黑帧');
  state.appVersion.value = '1.2.0';
  assert.equal(state.feedDiagVisible.value, false, 'release builds never render the diag line');
});

// ---------- 1.2.0-test5 暂停只许一个中央指示 ----------

test('manual pause never raises the persistent tap-to-play layer (single center indicator)', async () => {
  const { state } = feedClient();
  await state.enterFeed();
  await flush();
  const item = state.feedItems.value[0];
  const fakeVideo = {
    paused: false, currentTime: 0,
    play: async () => { fakeVideo.paused = false; },
    pause: () => { fakeVideo.paused = true; }
  };
  state.registerFeedVideo(item, fakeVideo);
  state.toggleFeedPlay(item); // 手动暂停（单击/空格同一条路径）
  assert.equal(fakeVideo.paused, true);
  assert.equal(state.feedFlash.value.icon, 'pause', 'the only center indicator is the pause flash');
  assert.equal(item.needsTap, false, 'manual pause must not raise the persistent tap layer');
  // 模板口径：is-tap 常驻层只许 needsTap（自动播放被拦）触发，旧的 !item.playing 条件不许回来
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf8');
  assert.ok(html.includes('item.needsTap && !item.error'), 'tap layer is gated on needsTap only');
  assert.ok(!html.includes('!item.playing && !item.error'), 'paused state no longer summons the persistent play button');
});
