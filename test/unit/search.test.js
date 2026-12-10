const { test } = require('node:test');
const assert = require('node:assert/strict');
const web = require('../../src/server/native/hongguo-search');
const app = require('../../src/server/native/hongguo-app-search');
const Service = require('../../src/server/services/dramaService').constructor;

function webDrama(id, title, metadata = {}) {
  return { name: title, video_data: { series_id: id, series_title: title, ...metadata } };
}

test('website search removes unrelated recommendations but keeps title, cast and genre matches', () => {
  const payload = { searchList: [
    webDrama('123456', '离婚以后'),
    webDrama('123457', '一生相伴', { series_intro: '离婚后的故事' }),
    webDrama('123458', '都市生活', { category_list: [{ name: '离婚' }] }),
    webDrama('123459', '重逢', { celebrities: [{ nickname: '离婚' }] }),
    webDrama('123460', '无关的推荐'),
  ], totalCount: 30, pageNum: 2, hasMore: true };
  const result = web.parseSearchResponse(payload, { keyword: '离婚' });
  assert.deepEqual(result.results.map(item => item.series_id), ['123456', '123457', '123458', '123459']);
  assert.equal(result.page, 2);
  assert.equal(result.hasMore, true);
});

test('unmatched recommendations produce a cached empty search without triggering App fallback', async t => {
  const originalWeb = web.searchHongguo, originalApp = app.searchApp;
  t.after(() => { web.searchHongguo = originalWeb; app.searchApp = originalApp; web.clearSearchCache(); });
  let requests = 0, appCalls = 0;
  const options = { retries: 0, request: async () => {
    requests++;
    return { searchList: [webDrama('123456', '无关推荐')], pageNum: 1, totalCount: '183', hasMore: true };
  } };
  web.clearSearchCache();
  web.searchHongguo = (keyword, pageOptions) => originalWeb(keyword, { ...options, ...pageOptions });
  app.searchApp = async () => { appCalls++; throw new Error('must not replace empty results'); };
  const service = new Service();
  for (let i = 0; i < 2; i++) {
    const result = await service.search('zzzxqv987654321');
    assert.deepEqual(result.results, []);
    assert.equal(result.total, 0);
    assert.equal(result.hasMore, false);
    assert.equal(result.error, undefined);
  }
  assert.equal(requests, 1);
  assert.equal(appCalls, 0);
});

test('unrecognizable website entries remain format failures rather than no-match results', () => {
  assert.throws(() => web.parseSearchResponse({ searchList: [{ unknown: true }] }, { keyword: '离婚' }),
    error => error.kind === 'format' && error.fallback === true);
});

test('App search fallback also suppresses unrelated recommendations', () => {
  const payload = { search_tabs: [{ tab_type: 11, has_more: true, data: [
    { video_data: [{ series_id: '123456', title: '重逢', celebrities: [{ nickname: '代高政' }] }] },
    { video_data: [{ series_id: '123457', title: '无关推荐' }] },
  ] }] };
  const matched = app.parseSearchPayload(payload, { keyword: '代高政' });
  assert.deepEqual(matched.results.map(item => item.series_id), ['123456']);
  assert.equal(matched.hasMore, true);
  const empty = app.parseSearchPayload(payload, { keyword: 'zzzxqv987654321', page: 2 });
  assert.deepEqual(empty.results, []);
  assert.equal(empty.page, 2);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextPage, null);
});

test('search relevance normalizes width and case and does not match unrelated IDs or URLs', () => {
  const payload = { searchList: [webDrama('123456', 'ＡＩ 都市故事', {
    series_cover: 'https://example.com/zzzxqv987654321', category_list: [{ name: '爱情' }],
  })] };
  assert.equal(web.parseSearchResponse(payload, { keyword: 'ai 爱情' }).results.length, 1);
  assert.equal(web.parseSearchResponse(payload, { keyword: '123456' }).results.length, 0);
  assert.equal(web.parseSearchResponse(payload, { keyword: 'zzzxqv987654321' }).results.length, 0);
});

test('fuzzy search: a one-character typo still finds the drama, unrelated stays out', () => {
  const payload = { searchList: [
    webDrama('123456', '离婚以后'),
    webDrama('123457', '无关的推荐'),
    webDrama('123458', '都市生活'),
  ], totalCount: 3, pageNum: 1, hasMore: false };
  const result = web.parseSearchResponse(payload, { keyword: '离昏以后' });
  assert.deepEqual(result.results.map(item => item.series_id), ['123456']);
});

test('fuzzy search: exact matches rank before fuzzy matches, upstream order kept within a tier', () => {
  const payload = { searchList: [
    webDrama('123457', '离异以后'),
    webDrama('123456', '离婚以后'),
    webDrama('123458', '离昏以后'),
    webDrama('123459', '无关的推荐'),
  ], totalCount: 4, pageNum: 1, hasMore: false };
  const result = web.parseSearchResponse(payload, { keyword: '离婚' });
  // 123456 精确命中排第一；123457（离异，1 字之差）与 123458（离昏，
  // 与关键词差 1 字）同为模糊档，排后面且保持上游相对顺序
  assert.deepEqual(result.results.map(item => item.series_id), ['123456', '123457', '123458']);
  const appPayload = { search_tabs: [{ tab_type: 11, has_more: false, data: [
    { video_data: [{ series_id: '123457', title: '离异以后' }] },
    { video_data: [{ series_id: '123456', title: '离婚以后' }] },
  ] }] };
  const appResult = app.parseSearchPayload(appPayload, { keyword: '离婚' });
  assert.deepEqual(appResult.results.map(item => item.series_id), ['123456', '123457']);
});

test('fuzzy search: a typo that matches nothing still returns empty, never popular fillers', () => {
  const payload = { searchList: [
    webDrama('123456', '离婚以后'),
    webDrama('123457', '都市生活'),
  ], totalCount: 2, pageNum: 1, hasMore: false };
  assert.deepEqual(web.parseSearchResponse(payload, { keyword: '外星人攻打地球' }).results, []);
});

test('search forwards page options and preserves App pagination cursor', async t => {
  const originalWeb = web.searchHongguo, originalApp = app.searchApp;
  t.after(() => { web.searchHongguo = originalWeb; app.searchApp = originalApp; });
  const service = new Service();
  web.searchHongguo = async (_, options) => ({ success: true, results: [], page: options.page });
  assert.equal((await service.search('离婚', 3)).page, 3);
  web.searchHongguo = async () => { throw new Error('offline'); };
  const cursor = { search_id: 'abc', next_offset: 20 };
  app.searchApp = async (_, options) => {
    if (options.page === 2) assert.deepEqual(options.cursor, cursor);
    return { results: [{ series_id: '1' }], page: options.page, hasMore: true, cursor };
  };
  assert.equal((await service.search('离婚', 1)).page, 1);
  assert.equal((await service.search('离婚', 2)).page, 2);
  await assert.rejects(service.search(['bad']), /搜索词/);
  await assert.rejects(service.search('离婚', -1), /页码/);
});

test('catalog preserves terminal empty pages and never substitutes another category', async t => {
  const catalog = require('../../src/server/native/hongguo-app-catalog');
  const original = catalog.browseList;
  t.after(() => { catalog.browseList = original; });
  const service = new Service();
  catalog.browseList = async () => ({ success: true, results: [], page: 2, hasMore: false });
  assert.equal((await service.catalog({ page: 2, category: 'comic-drama' })).page, 2);
  catalog.browseList = async () => ({ success: false, error: 'upstream unavailable' });
  await assert.rejects(service.catalog({ category: 'comic-drama' }), /所选分类/);
});

test('HEIC covers convert to the JPEG variant in both search paths', () => {
  const heic = 'https://p3-reading-sign.fqnovelpic.com/novel-pic/moshi-s1~tplv-81nmtwyey9.heic';
  const jpeg = 'https://p3-novel.byteimg.com/novel-pic/moshi-s1~tplv-shrink:640:0.image';
  const webResult = web.parseSearchResponse({ searchList: [
    webDrama('7704618397866150936', '末世降临我以长刀斩神魔!', { series_cover: heic, episode_cnt: 269 }),
  ], totalCount: 1, pageNum: 1, hasMore: false }, { keyword: '末世降临' });
  assert.equal(webResult.results[0].cover, jpeg);
  const appResult = app.parseSearchPayload({ search_tabs: [{ tab_type: 11, has_more: false, data: [
    { video_data: [{ series_id: '7704618397866150936', title: '末世降临我以长刀斩神魔!', cover: heic, episode_cnt: 269 }] },
  ] }] }, { keyword: '末世降临' });
  assert.equal(appResult.results[0].cover, jpeg);
  // 封面字段带转义斜杠时同样转换（官网返回常含 \/ 转义）
  const escaped = web.parseSearchResponse({ searchList: [
    webDrama('7704618397866150936', '末世降临我以长刀斩神魔!', { series_cover: 'https:\\/\\/p3-reading-sign.fqnovelpic.com\\/novel-pic\\/moshi-s1~tplv-81nmtwyey9.heic', episode_cnt: 269 }),
  ], totalCount: 1, pageNum: 1, hasMore: false }, { keyword: '末世降临' });
  assert.equal(escaped.results[0].cover, jpeg);
});

test('service.search retries the website once on transient failure before App fallback', async t => {
  const originalWeb = web.searchHongguo, originalApp = app.searchApp;
  t.after(() => { web.searchHongguo = originalWeb; app.searchApp = originalApp; web.clearSearchCache(); });
  web.clearSearchCache();
  const service = new Service();
  let webCalls = 0, appCalls = 0;
  const webOk = { success: true, results: [{ series_id: '7704618397866150936', series_title: '末世降临我以长刀斩神魔!' }], page: 1, hasMore: false };
  app.searchApp = async () => { appCalls++; return { results: [], page: 1, hasMore: false }; };
  // 第 1 次 502、第 2 次成功：重试命中，不走 App
  web.searchHongguo = async () => { webCalls++; if (webCalls === 1) throw new Error('HTTP 502'); return webOk; };
  const retried = await service.search('末世降临我以长刀斩神魔');
  assert.deepEqual(retried.results.map(r => r.series_id), ['7704618397866150936']);
  assert.equal(webCalls, 2);
  assert.equal(appCalls, 0);
  // 两次都失败：才回退到 App
  webCalls = 0; appCalls = 0;
  web.searchHongguo = async () => { webCalls++; throw new Error('HTTP 502'); };
  app.searchApp = async () => { appCalls++; return { results: [{ series_id: '7704618397866150936' }], page: 1, hasMore: false }; };
  const fallback = await service.search('末世降临我以长刀斩神魔');
  assert.deepEqual(fallback.results.map(r => r.series_id), ['7704618397866150936']);
  assert.equal(webCalls, 2);
  assert.equal(appCalls, 1);
});
