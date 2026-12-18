const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function client(fetch) {
  let state;
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/client/js/app.js'), 'utf8'), {
    Vue: {
      ref: value => ({ value }),
      computed: fn => ({ get value() { return fn(); } }),
      nextTick: async fn => { if (fn) fn(); },
      watch() {}, onMounted() {}, onUnmounted() {},
      createApp: options => ({ mount() { state = options.setup(); } })
    },
    navigator: { userAgent: '' },
    document: { documentElement: { classList: { add() {} } }, body: { classList: { toggle() {} } } },
    fetch, console,
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    window: { addEventListener() {}, removeEventListener() {} }
  });
  return state;
}
const response = data => ({ ok: true, json: async () => data });

test('feed like count formats without fabricating numbers', () => {
  const state = client(async () => response([]));
  assert.equal(state.formatLikeCount(''), '');
  assert.equal(state.formatLikeCount(null), '');
  assert.equal(state.formatLikeCount(0), '');
  assert.equal(state.formatLikeCount('abc'), '');
  assert.equal(state.formatLikeCount(999), '999');
  assert.equal(state.formatLikeCount('12345'), '1.2万');
  assert.equal(state.formatLikeCount(20000), '2万');
  assert.equal(state.formatLikeCount('3.5万'), '3.5万'); // 上游已带单位则原样
});

test('history resume refetches episodes bypassing cache once when first fetch is empty/fails', async () => {
  const service = require('../../src/server/services/dramaService');
  const good = {
    series_title: '剧', cover: '', total: 1, intro: '', tags: [], social_info: null, celebrities: [],
    episodes: [{ vid: '11', vid_index: 1, title: '第1集' }]
  };
  // 首拉空分集 + resume -> 强制补拉
  const calls = [];
  const detail = await service.getSeriesDetail('123', {
    resume: true,
    fetchEpisodeList: async (sid, opts) => { calls.push(opts); return opts?.force ? good : { episodes: [] }; }
  });
  assert.equal(detail.episodes.length, 1);
  assert.deepEqual(calls, [undefined, { force: true }]);
  // 首拉抛错 + resume -> 强制补拉
  let n = 0;
  const detail2 = await service.getSeriesDetail('123', {
    resume: true,
    fetchEpisodeList: async () => { if (++n === 1) throw new Error('boom'); return good; }
  });
  assert.equal(detail2.episodes.length, 1);
  // 非 resume 不补拉，错误原样抛
  await assert.rejects(
    service.getSeriesDetail('123', { fetchEpisodeList: async () => { throw new Error('boom'); } }),
    /boom/
  );
  await assert.rejects(
    service.getSeriesDetail('123', { fetchEpisodeList: async () => ({ episodes: [] }) }),
    /未获取到该短剧的分集列表/
  );
});
