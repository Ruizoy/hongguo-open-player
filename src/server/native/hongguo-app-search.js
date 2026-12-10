// Registered, signed App search; the caller chooses website/new-release fallback.
const { signedSearchRequest, parseSearchInteger, requestJson } = require('./app-source');
const { getPlaybackDevice } = require('./playback-device');
const { searchMatchTier } = require('./search-relevance');
const { displayCoverUrl } = require('./cover-url');

const SEARCH_TAB = 11;
const DEFAULT_TIMEOUT_MS = 8000;

function appError(message, code) {
  return Object.assign(new Error(message), { code });
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function appCover(value) {
  const url = String(value || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  // The App returns HEIC variants that Chromium may not decode; leave them blank rather than a broken card.
  return /\.heic(?:\?|$)/i.test(url) ? '' : url;
}

async function defaultRequest(signed, deadline) {
  const remaining = Math.max(1, deadline - Date.now());
  try {
    return await requestJson(signed.url, { method: 'GET', headers: signed.headers }, deadline, AbortSignal.timeout(remaining));
  } catch (error) {
    const code = error.code === 'ETIMEDOUT' || error.name === 'AbortError' || error.name === 'TimeoutError' ? 'APP_TIMEOUT'
      : /未返回有效数据|空响应/i.test(error.message) ? 'APP_EMPTY'
      : error.code || 'APP_NETWORK';
    throw appError(code === 'APP_TIMEOUT' ? 'App 搜索超时' : 'App 搜索暂不可用', code);
  }
}

function parseSearchPayload(payload, { page = 1, keyword = '' } = {}) {
  page = parseSearchInteger(page);
  if (page === null || page < 1 || page > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (!payload || typeof payload !== 'object') throw appError('App 搜索返回空响应', 'APP_EMPTY');
  if (Number(payload.code ?? 0) !== 0) throw appError('App 搜索返回业务错误', 'APP_BUSINESS');
  const tabs = Array.isArray(payload.search_tabs) ? payload.search_tabs : payload.data?.search_tabs;
  if (!Array.isArray(tabs)) throw appError('App 搜索数据结构异常', 'APP_SCHEMA');
  const tab = tabs.find(item => Number(item?.tab_type) === SEARCH_TAB);
  if (!tab) throw appError('App 搜索暂未返回短剧结果', 'APP_TAB_MISSING');
  const seen = new Set(), scored = [];
  for (const cell of Array.isArray(tab.data) ? tab.data : []) {
    const video = (Array.isArray(cell?.video_data) ? cell.video_data : [])
      .find(item => /^\d{1,30}$/.test(String(item?.series_id || '')));
    // Header/ad/search-suggestion cells have no video_data; their book_id is not a drama.
    if (!video) continue;
    const seriesId = String(video.series_id);
    const title = cleanTitle(cell?.search_high_light?.title?.text || video.title || cell?.cell_name || '');
    if (!title || seen.has(seriesId)) continue;
    seen.add(seriesId);
    const tier = searchMatchTier(keyword, title, video?.series_intro, video?.video_desc,
      cell?.series_intro, video?.tags, video?.category_list, video?.celebrities,
      cell?.search_high_light);
    if (!tier) continue;
    scored.push({ tier, item: {
      series_id: seriesId,
      series_title: title,
      cover: displayCoverUrl(video?.cover),
      episode_count: Number(video?.episode_cnt ?? video?.episode_count ?? 0) || 0,
      description: cleanTitle(video?.series_intro || video?.video_desc || cell?.series_intro || ''),
      source: 'hongguo',
      url: `https://hongguoduanju.com/detail?series_id=${seriesId}`,
    } });
  }
  // 精确命中排前面，模糊命中排后面；同档内保持上游原序（sort 是稳定的）。
  scored.sort((a, b) => b.tier - a.tier);
  const results = scored.map(entry => entry.item);
  const hasMore = results.length > 0 && tab.has_more === true && page < 50;
  return {
    success: true,
    results,
    page,
    total: 0,
    totalPages: 0,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    channel: 'app',
    cursor: {
      search_id: String(tab.search_id || ''),
      passback: String(tab.passback || ''),
      next_offset: parseSearchInteger(tab.next_offset),
    },
  };
}

async function searchApp(keyword, { page = 1, cursor = null, deadline = 0, request = defaultRequest } = {}) {
  const kw = cleanTitle(keyword);
  if (!kw || kw.length > 80) throw appError('App 搜索词无效', 'APP_INPUT');
  const pg = parseSearchInteger(page);
  if (pg === null || pg < 1 || pg > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (pg > 1 && !cursor?.search_id && !cursor?.passback && parseSearchInteger(cursor?.next_offset) === null) {
    throw appError('App 搜索游标已失效，请重新搜索', 'APP_CURSOR');
  }
  const budget = Number(deadline) > 0 ? deadline : Date.now() + DEFAULT_TIMEOUT_MS;
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const identity = await getPlaybackDevice(requestJson);
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const signed = signedSearchRequest({ keyword: kw, page: pg, cursor, identity });
  const payload = await request(signed, budget);
  return parseSearchPayload(payload, { page: pg, keyword: kw });
}

// App 搜索的“系列剧”单元（cell_name 为“系列剧”，show_type 612）：同系列各季
// 的完整卡片藏在它 lynx_data.cell_data[].video_data 里（官网搜索失败回退到
// App 搜索时，主结果只有当前 1 季，这个单元是找回其他季的数据源）。
// 只取单元里的卡片，不认无关字段；当前季本身不在单元里，由调用方补。
function parseSeriesGroup(payload, { keyword = '' } = {}) {
  if (!payload || typeof payload !== 'object') return [];
  const tabs = Array.isArray(payload.search_tabs) ? payload.search_tabs : payload.data?.search_tabs;
  if (!Array.isArray(tabs)) return [];
  const tab = tabs.find(item => Number(item?.tab_type) === SEARCH_TAB);
  if (!tab) return [];
  const group = (Array.isArray(tab.data) ? tab.data : [])
    .find(cell => cell?.cell_name === '系列剧' || Number(cell?.show_type) === 612);
  if (!group) return [];
  let lynx = group.lynx_data;
  if (typeof lynx === 'string') {
    try { lynx = JSON.parse(lynx); } catch (_) { return []; }
  }
  const cells = Array.isArray(lynx?.cell_data) ? lynx.cell_data : [];
  const seen = new Set(), seasons = [];
  for (const sub of cells) {
    for (const video of Array.isArray(sub?.video_data) ? sub.video_data : []) {
      const seriesId = String(video?.series_id || '').trim();
      const title = cleanTitle(video?.title || video?.series_title || '');
      if (!/^\d{1,30}$/.test(seriesId) || !title || seen.has(seriesId)) continue;
      seen.add(seriesId);
      seasons.push({
        series_id: seriesId,
        series_title: title,
        cover: displayCoverUrl(video?.cover),
        episode_count: Number(video?.episode_cnt ?? video?.episode_count ?? 0) || 0,
        description: cleanTitle(video?.series_intro || video?.video_desc || ''),
      });
    }
  }
  return seasons;
}

// 用一次 App 搜索取某剧的系列组各季（不走 parseSearchPayload 的主结果）。
async function fetchSeriesGroup(keyword, { deadline = 0, request = defaultRequest } = {}) {
  const kw = cleanTitle(keyword);
  if (!kw || kw.length > 80) throw appError('App 搜索词无效', 'APP_INPUT');
  const budget = Number(deadline) > 0 ? deadline : Date.now() + DEFAULT_TIMEOUT_MS;
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const identity = await getPlaybackDevice(requestJson);
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const signed = signedSearchRequest({ keyword: kw, page: 1, identity });
  const payload = await request(signed, budget);
  return parseSeriesGroup(payload, { keyword: kw });
}

module.exports = { searchApp, parseSearchPayload, parseSeriesGroup, fetchSeriesGroup, cleanTitle, appCover, DEFAULT_TIMEOUT_MS };
