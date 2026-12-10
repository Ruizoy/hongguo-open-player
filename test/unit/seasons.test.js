const { test } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../../src/server/native/hongguo-app-search');
const Service = require('../../src/server/services/dramaService').constructor;

// 按真实 App 搜索结构精简的 fixture：主结果 1 季（第 1 季）+ “系列剧”单元
// （lynx_data.cell_data 里是第 2~4 季的完整卡片），另加一个无关的书目单元。
function appPayloadWithGroup() {
  const groupVideo = (id, title, ep) => ({
    series_id: id, title, episode_cnt: ep, cover: `cover-${id}`,
    series_intro: `${title}简介`,
  });
  return { search_tabs: [{ tab_type: 11, has_more: true, data: [
    { video_data: [{ series_id: '7704618397866150936', title: '末世降临我以长刀斩神魔!', episode_cnt: 269 }] },
    { cell_id: 1001, show_type: 612, cell_name: '系列剧',
      lynx_data: JSON.stringify({ cell_data: [
        { cell_id: 0, show_type: 531, video_data: [groupVideo('7709389565676506136', '末世降临我以长刀斩神魔!第二季', 243)] },
        { cell_id: 1, show_type: 531, video_data: [groupVideo('7711920984193780760', '末世降临我以长刀斩神魔！第三季', 334)] },
        { cell_id: 2, show_type: 531, video_data: [groupVideo('7713906109680995352', '末世降临我以长刀斩神魔！第四季', 242)] },
      ] }) },
    { cell_id: 1002, show_type: 392, book_id: '7113447411783044132' },
  ] }] };
}

test('series group: parses seasons from the App search 系列剧 cell', () => {
  const seasons = app.parseSeriesGroup(appPayloadWithGroup(), { keyword: '末世降临我以长刀斩神魔' });
  assert.deepEqual(seasons.map(s => s.series_id), [
    '7709389565676506136', '7711920984193780760', '7713906109680995352',
  ]);
  assert.deepEqual(seasons.map(s => s.series_title), [
    '末世降临我以长刀斩神魔!第二季',
    '末世降临我以长刀斩神魔！第三季',
    '末世降临我以长刀斩神魔！第四季',
  ]);
  assert.deepEqual(seasons.map(s => s.episode_count), [243, 334, 242]);
});

test('series group: no group cell, malformed lynx data, or non-object payload yields []', () => {
  assert.deepEqual(app.parseSeriesGroup({ search_tabs: [{ tab_type: 11, data: [] }] }), []);
  assert.deepEqual(app.parseSeriesGroup({ search_tabs: [{ tab_type: 9, data: [] }] }), []);
  const broken = appPayloadWithGroup();
  broken.search_tabs[0].data[1].lynx_data = '{not json';
  assert.deepEqual(app.parseSeriesGroup(broken), []);
  assert.deepEqual(app.parseSeriesGroup(null), []);
  // lynx_data 已是对象时同样解析
  const parsed = appPayloadWithGroup();
  parsed.search_tabs[0].data[1].lynx_data = JSON.parse(parsed.search_tabs[0].data[1].lynx_data);
  assert.equal(app.parseSeriesGroup(parsed).length, 3);
});

test('series group: search fallback still returns only the main video cell, never the group', () => {
  const matched = app.parseSearchPayload(appPayloadWithGroup(), { keyword: '末世降临我以长刀斩神魔' });
  assert.deepEqual(matched.results.map(item => item.series_id), ['7704618397866150936']);
});

const S = (id, title, ep) => ({ series_id: id, series_title: title, cover: '', episode_count: ep });

test('getSeriesSeasons: merges web search and App group, dedupes by series_id', async () => {
  const service = new Service();
  const web = async () => ({ results: [S('7704618397866150936', '末世降临我以长刀斩神魔!', 269)], hasMore: false });
  const appGroup = async () => [
    S('7709389565676506136', '末世降临我以长刀斩神魔!第二季', 243),
    S('7711920984193780760', '末世降临我以长刀斩神魔！第三季', 334),
    S('7713906109680995352', '末世降临我以长刀斩神魔！第四季', 242),
    S('7715389695324064792', '末世降临我以长刀斩神魔！第五季', 285),
    S('7704618397866150936', '末世降临我以长刀斩神魔!', 269),
  ];
  const out = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', { webSearch: web, appGroup });
  assert.deepEqual(out.results.map(r => r.series_id), [
    '7704618397866150936', '7709389565676506136', '7711920984193780760',
    '7713906109680995352', '7715389695324064792',
  ]);
  assert.deepEqual(out.sources, { web: 1, app: 4 });
});

test('getSeriesSeasons: either source failing still returns the other side', async () => {
  const service = new Service();
  const web = async () => ({ results: [S('7704618397866150936', '末世降临我以长刀斩神魔!', 269)], hasMore: false });
  const appGroup = async () => [
    S('7709389565676506136', '末世降临我以长刀斩神魔!第二季', 243),
    S('7711920984193780760', '末世降临我以长刀斩神魔！第三季', 334),
  ];
  const webOnly = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', {
    webSearch: web, appGroup: async () => { throw new Error('app offline'); },
  });
  assert.deepEqual(webOnly.results.map(r => r.series_id), ['7704618397866150936']);
  const appOnly = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', {
    webSearch: async () => { throw new Error('web offline'); }, appGroup,
  });
  assert.deepEqual(appOnly.results.map(r => r.series_id), ['7709389565676506136', '7711920984193780760']);
  const none = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', {
    webSearch: async () => { throw new Error('web offline'); },
    appGroup: async () => { throw new Error('app offline'); },
  });
  assert.deepEqual(none.results, []);
  assert.deepEqual(await service.getSeriesSeasons('', '末世降临我以长刀斩神魔!'), { results: [], sources: { web: 0, app: 0 } });
  assert.deepEqual(await service.getSeriesSeasons('7704618397866150936', ''), { results: [], sources: { web: 0, app: 0 } });
});

test('getSeriesSeasons: web page 2 is fetched when page 1 hasMore and at least 5 rows', async () => {
  const service = new Service();
  const pages = [];
  const web = async (kw, { page }) => {
    pages.push(page);
    if (page === 1) return { results: [1, 2, 3, 4, 5].map(i => S(`770000000000000000${i}`, `剧第${i}季`, 10)), hasMore: true };
    return { results: [S('7700000000000000006', '剧第6季', 10)], hasMore: false };
  };
  const out = await service.getSeriesSeasons('7700000000000000001', '剧', { webSearch: web, appGroup: async () => [] });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(out.results.length, 6);
});

const HEIC = id => `https://p3-reading-sign.fqnovelpic.com/novel-pic/moshi-${id}~tplv-81nmtwyey9.heic`;
const JPEG = id => `https://p3-novel.byteimg.com/novel-pic/moshi-${id}~tplv-shrink:640:0.image`;

test('series group: HEIC covers convert to the JPEG variant', () => {
  const payload = appPayloadWithGroup();
  payload.search_tabs[0].data[1].lynx_data = JSON.stringify({ cell_data: [
    { video_data: [{ series_id: '7709389565676506136', title: '末世降临我以长刀斩神魔!第二季', episode_cnt: 243, cover: HEIC('s2') }] },
    { video_data: [{ series_id: '7711920984193780760', title: '末世降临我以长刀斩神魔！第三季', episode_cnt: 334, cover: 'https://example.com/s3.jpg' }] },
  ] });
  const seasons = app.parseSeriesGroup(payload, { keyword: '末世降临我以长刀斩神魔' });
  assert.deepEqual(seasons.map(s => s.cover), [JPEG('s2'), 'https://example.com/s3.jpg']);
});

test('getSeriesSeasons: website retries once on transient failure, season 5 survives a 502', async () => {
  const service = new Service();
  const five = [
    S('7704618397866150936', '末世降临我以长刀斩神魔!', 269),
    S('7709389565676506136', '末世降临我以长刀斩神魔!第二季', 243),
    S('7711920984193780760', '末世降临我以长刀斩神魔！第三季', 334),
    S('7713906109680995352', '末世降临我以长刀斩神魔！第四季', 242),
    S('7715389695324064792', '末世降临我以长刀斩神魔！第五季', 285),
  ];
  let calls = 0;
  const flakyWeb = async () => { calls++; if (calls === 1) throw new Error('HTTP 502'); return { results: five, hasMore: false }; };
  const out = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', {
    webSearch: flakyWeb, appGroup: async () => [],
  });
  assert.equal(calls, 2);
  assert.deepEqual(out.results.map(r => r.series_id), five.map(s => s.series_id));
  // 两次都 502：官网源丢了，只剩 App 系列组（第 2~4 季）——第 5 季只在官网源里，
  // 官网持续不可用时确实找不回来，这里只保证不崩、其余季都在。
  const dead = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', {
    webSearch: async () => { throw new Error('HTTP 502'); },
    appGroup: async () => five.slice(1, 4),
  });
  assert.deepEqual(dead.results.map(r => r.series_id), [
    '7709389565676506136', '7711920984193780760', '7713906109680995352',
  ]);
});

test('getSeriesSeasons: covers convert to JPEG and empty covers fall back to a sibling season', async () => {
  const service = new Service();
  const web = async () => ({ results: [
    { series_id: '7704618397866150936', series_title: '末世降临我以长刀斩神魔!', cover: HEIC('s1'), episode_count: 269 },
  ], hasMore: false });
  const appGroup = async () => [
    { series_id: '7709389565676506136', series_title: '末世降临我以长刀斩神魔!第二季', cover: '', episode_count: 243 },
    { series_id: '7711920984193780760', series_title: '末世降临我以长刀斩神魔！第三季', cover: HEIC('s3'), episode_count: 334 },
  ];
  const out = await service.getSeriesSeasons('7704618397866150936', '末世降临我以长刀斩神魔!', { webSearch: web, appGroup });
  assert.deepEqual(out.results.map(r => r.cover), [JPEG('s1'), JPEG('s1'), JPEG('s3')]);
});
