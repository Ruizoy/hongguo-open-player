// SPDX-License-Identifier: GPL-3.0-only
const hg = require('../native/hongguo');
const hgSearch = require('../native/hongguo-search');
const hgAppSearch = require('../native/hongguo-app-search');
const hgCatalog = require('../native/hongguo-app-catalog');
const hgActor = require('../native/hongguo-actor');
const appSource = require('../native/app-source');
const { displayCoverUrl } = require('../native/cover-url');
const logger = require('./logger');

const WEB_RETRY_DELAY_MS = 500;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 官网搜索偶发 502（实测约 1/3 的调用），searchHongguo 内部只重试 1 次，
// 两次都 502 就会直接回退到 App 搜索——第 5 季这类只在官网源里的内容就
// 彻底丢了。这里在外层再补 1 次（退避 500ms）：502 失败很快，重试成本低；
// 两次外层调用各含 1 次内部重试，连续 4 次失败才真正回退。
async function searchWebWithRetry(webFn, keyword, options) {
  try {
    return await webFn(keyword, options);
  } catch (e) {
    logger.warn('DramaService', `官网搜索失败，重试 1 次 keyword="${keyword}": ${e.message}`);
    await delay(WEB_RETRY_DELAY_MS);
    return webFn(keyword, options);
  }
}

class DramaService {
  constructor() {
    this.searchSessions = new Map();
  }

  /**
   * 搜索短剧
   */
  async search(keyword, page = 1) {
    if (keyword === undefined || keyword === '') {
      return { results: [], total: 0, page: 1, hasMore: false };
    }
    if (typeof keyword !== 'string' || keyword.trim().length > 80) {
      throw Object.assign(new Error('搜索词需为 1 至 80 字的文本'), { status: 400 });
    }
    page = Number(page);
    if (!Number.isInteger(page) || page < 1 || page > 50) {
      throw Object.assign(new Error('页码需为 1 至 50 的整数'), { status: 400 });
    }
    const cleanKw = keyword.trim();
    if (!cleanKw) return { results: [], total: 0, page, hasMore: false };
    const t0 = Date.now();
    logger.info('DramaService', `开始搜索短剧 keyword="${cleanKw}", page=${page}`);
    try {
      const res = await searchWebWithRetry(
        (k, opts) => hgSearch.searchHongguo(k, opts), cleanKw, { page });
      if (res && Array.isArray(res.results) && res.success !== false) {
        logger.info('DramaService', `Web端搜索成功 keyword="${cleanKw}": 返回 ${res.results.length} 部短剧, 耗时 ${Date.now() - t0}ms`);
        return res;
      }
    } catch (e) {
      logger.warn('DramaService', `Web端搜索失败，尝试回退至App端搜索: ${e.message}`);
    }

    // 回退到 App 端搜索
    try {
      let session = this.searchSessions.get(cleanKw);
      if (page === 1 || !session || session.expires <= Date.now()) {
        session = { expires: Date.now() + 120000, cursors: new Map() };
        this.searchSessions.delete(cleanKw);
        this.searchSessions.set(cleanKw, session);
        if (this.searchSessions.size > 30) this.searchSessions.delete(this.searchSessions.keys().next().value);
      }
      const appRes = await hgAppSearch.searchApp(cleanKw, { page, cursor: session.cursors.get(page) });
      if (appRes?.hasMore && appRes.cursor) session.cursors.set(page + 1, appRes.cursor);
      logger.info('DramaService', `App端搜索完成 keyword="${cleanKw}": 返回 ${appRes?.results?.length || 0} 部短剧, 耗时 ${Date.now() - t0}ms`);
      return appRes || { results: [], total: 0, page: 1, hasMore: false };
    } catch (e) {
      logger.error('DramaService', `App端搜索失败 keyword="${cleanKw}": ${e.message}`);
      return { results: [], total: 0, page: 1, hasMore: false, error: e.message };
    }
  }

  /**
   * 取某系列的全部季：官网搜索（主源，通常已含全部季）+ App 搜索的“系列剧”
   * 单元（补源；官网搜索失败回退到 App 搜索时主结果只有当前 1 季，系列组
   * 单元里才有其他季）。两路各取各的，任一路失败不影响另一路；合并后按
   * series_id 去重。调用方（客户端）再按基础标题匹配、按季号排序。
   * webSearch / appGroup 为依赖注入（默认走真实上游；测试与探针可替 stub）。
   */
  async getSeriesSeasons(seriesId, baseTitle, { webSearch, appGroup } = {}) {
    const sid = String(seriesId || '').trim();
    const kw = String(baseTitle || '').trim().slice(0, 80);
    if (!/^\d{1,30}$/.test(sid) || !kw) return { results: [], sources: { web: 0, app: 0 } };
    const webFn = typeof webSearch === 'function'
      ? webSearch : (k, opts) => hgSearch.searchHongguo(k, opts);
    const appFn = typeof appGroup === 'function'
      ? appGroup : (k) => hgAppSearch.fetchSeriesGroup(k);
    const merged = new Map();
    let webCount = 0, appCount = 0;
    try {
      const res1 = await searchWebWithRetry(webFn, kw, { page: 1 });
      let list = Array.isArray(res1?.results) ? [...res1.results] : [];
      if (res1?.hasMore && list.length >= 5) {
        try {
          const res2 = await webFn(kw, { page: 2 });
          if (Array.isArray(res2?.results)) list = list.concat(res2.results);
        } catch (_) {}
      }
      for (const item of list) {
        if (!item?.series_id || merged.has(String(item.series_id))) continue;
        merged.set(String(item.series_id), {
          series_id: String(item.series_id),
          series_title: item.series_title || '',
          cover: displayCoverUrl(item.cover || ''),
          episode_count: Number(item.episode_count ?? item.total ?? 0) || 0,
          total: Number(item.total ?? item.episode_count ?? 0) || 0,
        });
      }
      webCount = merged.size;
    } catch (e) {
      logger.warn('DramaService', `系列各季官网搜索失败 series=${sid}: ${e.message}`);
    }
    try {
      const group = await appFn(kw);
      for (const item of Array.isArray(group) ? group : []) {
        if (!item?.series_id || merged.has(String(item.series_id))) continue;
        merged.set(String(item.series_id), {
          series_id: String(item.series_id),
          series_title: item.series_title || '',
          cover: displayCoverUrl(item.cover || ''),
          episode_count: Number(item.episode_count ?? 0) || 0,
          total: Number(item.episode_count ?? 0) || 0,
        });
      }
      appCount = merged.size - webCount;
    } catch (e) {
      logger.warn('DramaService', `系列各季 App 系列组失败 series=${sid}: ${e.message}`);
    }
    // 同系列封面兜底：个别季拿不到封面时，用同系列已有的第一张封面顶上，
    // 不要留空白（各季海报本来就是同一套主视觉）。
    const fallbackCover = [...merged.values()].map(v => v.cover).find(Boolean) || '';
    if (fallbackCover) {
      for (const item of merged.values()) if (!item.cover) item.cover = fallbackCover;
    }
    return { results: [...merged.values()], sources: { web: webCount, app: appCount } };
  }

  /**
   * 浏览剧场列表/分类
   */
  async catalog(options = {}) {
    const page = Number(options.page) || 1;
    const category = options.category || 'hot-drama';
    const genre = options.genre || '';
    const t0 = Date.now();
    logger.info('DramaService', `获取分类短剧列表 category=${category}, genre="${genre}", page=${page}`);
    try {
      let res = await hgCatalog.browseList({ page, category, genre });
      // 分页游标链断裂（会话过期/跳页）时，从第 1 页逐页重建游标再取目标页，
      // 避免用户点「下一页」却得到空列表。重建上限 12 页，超出则按原错误走降级。
      if (res && res.success === false && res.code === 'APP_CURSOR' && page > 1 && page <= 12) {
        logger.warn('DramaService', `App 目录游标失效，重建游标链至第 ${page} 页`);
        for (let walk = 1; walk < page; walk++) {
          const step = await hgCatalog.browseList({ page: walk, category, genre });
          if (!step || step.success === false) break;
        }
        res = await hgCatalog.browseList({ page, category, genre });
      }
      if (res && res.success !== false && Array.isArray(res.results)) {
        logger.info('DramaService', `成功获取分类短剧: 返回 ${res.results.length} 部短剧, total=${res.total}, 耗时 ${Date.now() - t0}ms`);
        return res;
      }
    } catch (e) {
      logger.warn('DramaService', `App端目录获取失败，尝试降级: ${e.message}`);
    }

    if (category !== 'hot-drama' || genre) {
      throw Object.assign(new Error('所选分类暂不可用，请稍后重试'), { status: 502 });
    }
    // Only the general hot chart can fall back to a general hot search.
    try {
      const fallback = await this.search('热播', page);
      if (fallback && Array.isArray(fallback.results) && fallback.results.length > 0) {
        logger.info('DramaService', `热播降级搜索成功: 返回 ${fallback.results.length} 条, 耗时 ${Date.now() - t0}ms`);
        return {
          results: fallback.results,
          page,
          total: fallback.total || fallback.results.length,
          hasMore: fallback.hasMore || false,
          fallback: true
        };
      }
    } catch (e) {
      logger.error('DramaService', `热播降级搜索亦失败: ${e.message}`);
    }

    return { results: [], page, total: 0, hasMore: false };
  }

  /**
   * 获取剧集详情及全部分集列表
   */
  async getSeriesDetail(seriesId, options = {}) {
    if (!seriesId) throw new Error('缺少 series_id 参数');
    const sid = String(seriesId).trim();
    const t0 = Date.now();
    logger.info('DramaService', `正在获取短剧分集详情 seriesId=${sid}`);
    // 历史恢复补拉分集（适配上游 aeb81cc）：本仓库没有上游那种「清理后分集
    // 被清空的本地剧集注册表」，分集每次现拉；等价风险是 60 秒分集缓存里
    // 压着一次空/坏结果，从观看历史恢复时直接卡住。故 resume 场景下首拉
    // 失败或分集为空时，绕过缓存强制补拉一次（仅一次，不无限重试）。
    const fetchEpisodeList = options.fetchEpisodeList || hg.fetchEpisodeList;
    let data = null;
    let firstError = null;
    try {
      data = await fetchEpisodeList(sid);
    } catch (error) {
      firstError = error;
    }
    if ((!data || !Array.isArray(data.episodes) || data.episodes.length === 0) && options.resume === true) {
      logger.warn('DramaService', `历史恢复首拉分集为空/失败，绕过缓存补拉一次 seriesId=${sid}${firstError ? `，原因: ${firstError.message}` : ''}`);
      data = await fetchEpisodeList(sid, { force: true });
      firstError = null;
    }
    if (firstError) throw firstError;
    if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) {
      logger.error('DramaService', `未能获取到短剧分集列表 seriesId=${sid}`);
      throw new Error('未获取到该短剧的分集列表');
    }
    logger.info('DramaService', `成功获取短剧详情: 《${data.series_title || ''}》(seriesId=${sid}), 共 ${data.episodes.length} 集, 耗时 ${Date.now() - t0}ms`);
    // 详情封面可能是 HEIC，Chromium 无法解码；与目录一致转换为可显示的 JPEG 变体，
    // 否则播放页保存到历史/收藏的封面会全部显示“暂无封面”。
    const cover = hgCatalog.catalogCover(data.cover);
    return {
      series_id: sid,
      series_title: data.series_title || '',
      cover,
      total: data.total || data.episodes.length,
      intro: data.intro || '',
      tags: Array.isArray(data.tags) ? data.tags : [],
      episode_label: data.episode_label || '',
      social_info: data.social_info || null,
      celebrities: Array.isArray(data.celebrities) ? data.celebrities : [],
      episodes: data.episodes.map(ep => ({
        vid: String(ep.vid),
        vid_index: Number(ep.vid_index),
        title: ep.title ? String(ep.title) : `第 ${ep.vid_index} 集`,
        series_id: sid,
        series_title: ep.series_title || data.series_title,
        cover: hgCatalog.catalogCover(ep.cover) || cover
      }))
    };
  }

  /**
   * 解析单集视频播放源和加密信息
   */
  async getPlayInfo(vid, quality = '1080p') {
    if (!vid) throw new Error('缺少 vid 参数');
    const t0 = Date.now();
    logger.info('DramaService', `解析单集播放元信息 vid=${vid}, quality=${quality}`);
    const playInfo = await appSource.fetchAppPlayUrl(String(vid), { quality, allowLowerQuality: true });
    if (!playInfo || !playInfo.url) {
      logger.error('DramaService', `未能解析到有效的播放地址 vid=${vid}`);
      throw new Error('未能解析到有效的播放地址');
    }
    const hasKey = !!playInfo.contentKey;
    const variantsCount = Array.isArray(playInfo.variants) ? playInfo.variants.length : 1;
    logger.info('DramaService', `播放元信息解析完成 vid=${vid}: 编码=${playInfo.codec || 'hevc'}, 清晰度=${playInfo.quality || quality}, 候选节点数=${variantsCount}, 解密Key=${hasKey ? '就绪' : '无'}, 耗时 ${Date.now() - t0}ms`);
    return {
      vid: String(vid),
      url: playInfo.url,
      codec: playInfo.codec || 'hevc',
      quality: playInfo.quality || quality,
      contentKeyHex: playInfo.contentKey ? (Buffer.isBuffer(playInfo.contentKey) ? playInfo.contentKey.toString('hex') : String(playInfo.contentKey)) : null,
      variants: Array.isArray(playInfo.variants) ? playInfo.variants.map(v => ({
        quality: v.quality,
        codec: v.codec,
        url: v.url
      })) : []
    };
  }

  /**
   * 获取剧星榜（演员排行榜）
   */
  async getActorRankings(options = {}) {
    return hgActor.fetchActorRankings(options);
  }

  /**
   * 获取演员主页详情
   */
  async getActorDetail(actorId) {
    return hgActor.fetchActorDetail(actorId);
  }

  /**
   * 获取演员参演短剧作品
   */
  async getActorWorks(actorId, options = {}) {
    return hgActor.fetchActorWorks(actorId, options);
  }
}

module.exports = new DramaService();
