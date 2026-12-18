const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// 与 client.test.js 相同的最小 harness：只跑 setup，不挂载真实 DOM。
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

test('nav customization: normalize drops unknown/dupes and never hides everything', () => {
  const state = client(async () => response([]));
  assert.deepEqual([...state.normalizeNavHidden(['history', 'history', 'nope', 42])], ['history']);
  const all = state.NAV_ENTRIES.map(entry => entry.key);
  const normalized = state.normalizeNavHidden(all);
  assert.equal(normalized.length, all.length - 1);
  assert.ok(!normalized.includes('feed-comic')); // 第一个入口强制保留防锁死
  assert.deepEqual([...state.normalizeNavHidden('junk')], []);
});

test('nav customization: hiding current page falls back to first visible; last entry cannot hide', async () => {
  const saved = [];
  const state = client(async (url, options) => {
    if (url === '/api/preferences') { saved.push(JSON.parse(options.body)); return response({}); }
    return response([]);
  });
  state.viewMode.value = 'catalog';
  state.currentTab.value = 'hot-drama';
  state.toggleNavEntry('hot-drama');
  assert.equal(state.viewMode.value, 'feed'); // 落到第一个可见入口（漫剧推荐）
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved.at(-1), { navHiddenEntries: ['hot-drama'] });
  // 隐藏到只剩一个后拒绝继续隐藏
  for (const entry of state.NAV_ENTRIES) {
    if (entry.key !== 'favorites' && state.isNavEntryVisible(entry.key)) state.toggleNavEntry(entry.key);
  }
  assert.equal(state.visibleNavEntries.value.length, 1);
  state.toggleNavEntry('favorites');
  assert.equal(state.visibleNavEntries.value.length, 1);
  assert.ok(state.isNavEntryVisible('favorites'));
  state.resetNavEntries();
  assert.equal(state.visibleNavEntries.value.length, state.NAV_ENTRIES.length);
});

test('danmaku official emoji: known codes parse to CDN ids, unknown tokens stay literal', () => {
  const state = client(async () => response([]));
  const parts = state.parseDanmakuText('好看[微笑][KISS][不存在的][马上有福]！');
  assert.deepEqual([...parts.map(part => part.type)], ['text', 'emoji', 'emoji', 'text', 'emoji', 'text']);
  assert.equal(parts[1].id, 1);
  assert.equal(parts[2].id, 35); // kiss 大小写不敏感
  assert.equal(parts[3].text, '[不存在的]');
  assert.equal(parts[4].id, 0); // 马上有福无官网图，仅 Unicode 回退
  assert.equal(state.danmakuDisplayText('[微笑]好[求爆更]'), '🙂好📣');
  assert.equal(state.danmakuDisplayText(null), '');
  // 53 个官网编号齐全且不重复
  const ids = new Set();
  for (const entry of ['微笑', '偷笑', '笑', '什么', '害羞', '爱慕', '飞吻', '奸笑', '尬笑', '思考', '撇嘴', '做鬼脸', '酷', '翻白眼', '惊呆', '震惊', '送心', '委屈', '快哭了', '笑哭', '哭', '大笑', '舔屏', '怒', '捂脸', '吐', '恐惧', '抓狂', '敬礼', '石化', 'ok', '赞', '爱心', '伤心', 'kiss', '懂了', '探究', '重拳出击', '吃瓜', '盯', '你细品', '赶稿中', '注意', '饱了', '码住', '学会了', '顶帖', '求爆更', '求关注', '爽', '鼓掌', '没看够', '送花']) {
    const [part] = state.parseDanmakuText(`[${entry}]`);
    assert.ok(part.id >= 1 && part.id <= 53, entry);
    ids.add(part.id);
  }
  assert.equal(ids.size, 53);
});

test('update badge and menu label follow update state', () => {
  const state = client(async () => response([]));
  assert.equal(state.updateBadgeVisible.value, false);
  assert.equal(state.updateMenuLabel.value, '检查更新');
  state.updateInfo.value = { version: '1.3.0' };
  assert.equal(state.updateBadgeVisible.value, true);
  assert.match(state.updateMenuLabel.value, /有新版本 v1\.3\.0/);
  state.updatePhase.value = 'downloading';
  state.updateProgress.value = 42;
  assert.equal(state.updateMenuLabel.value, '正在下载更新 42%');
  state.updatePhase.value = 'verifying';
  assert.match(state.updateMenuLabel.value, /校验/);
  state.updatePhase.value = 'applying';
  assert.match(state.updateMenuLabel.value, /安装/);
});

test('lights-off toggles and persists preference', async () => {
  const saved = [];
  const state = client(async (url, options) => {
    if (url === '/api/preferences') { saved.push(JSON.parse(options.body)); return response({}); }
    return response([]);
  });
  state.toggleLightsOff();
  assert.equal(state.lightsOff.value, true);
  state.toggleLightsOff(false);
  assert.equal(state.lightsOff.value, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [{ lightsOff: true }, { lightsOff: false }]);
});

test('index.html template compiles to parseable JS (no escaped quotes in attributes)', () => {
  const { compile } = require('@vue/compiler-dom');
  const html = fs.readFileSync(require.resolve('../../src/client/index.html'), 'utf8');
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/)[1]
    .replace(/<script[\s\S]*?<\/script>/g, '');
  const { code } = compile(body, { mode: 'function' });
  // 生成代码必须能被 JS 引擎解析；属性里写 \' 会在这里抛 SyntaxError，
  // 浏览器端表现为启动黑屏（真机验证曾漏检，故补此测试）。
  assert.doesNotThrow(() => new Function('Vue', code));
});
