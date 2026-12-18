// SPDX-License-Identifier: GPL-3.0-only
/**
 * 旧版（hongguo-open-player 1.x）数据迁移到新底座存储。
 *
 * 旧版数据：<旧 userData>/data/user_data.json
 *   { history: {series_id: {series_id, series_title, cover, episode_index(1 基),
 *       vid, position_sec, duration_sec, updated_at, watched_indexes?}},
 *     favorites: {series_id: {series_id, series_title, cover, episode_count?, updated_at}},
 *     searchHistory: string[], preferences: {...} }
 * 旧版主进程把 HONGGUO_DATA_DIR 设为 app.getPath('userData')/data，
 * 且旧版 productName 与新版同为「红果开源播放器」，userData 目录重合：
 * 新版 data.json 与旧版 data/user_data.json 并存于同一目录。
 *
 * 新底座存储：userData/data.json（settings/series）+ data.playback.json。
 * 幂等：settings.legacy_migration 标记，导入成功后写入，重复启动直接跳过；
 * 未找到旧数据时不写标记（之后放回旧数据仍可导入）；失败不阻断启动。
 */
const fs = require('fs');
const path = require('path');

const MIGRATION_VERSION = 1;

function candidateLegacyFiles({ env = {}, userDataDir = '', appDataDir = '', execDir = '' } = {}) {
  const files = [];
  const push = (dir) => {
    if (dir) files.push(path.join(dir, 'user_data.json'));
  };
  if (env.HONGGUO_DATA_DIR) push(env.HONGGUO_DATA_DIR);
  if (userDataDir) push(path.join(userDataDir, 'data'));
  if (appDataDir) {
    push(path.join(appDataDir, '红果开源播放器', 'data'));
    push(path.join(appDataDir, 'hongguo-open-player', 'data'));
  }
  if (execDir) push(path.join(execDir, 'data'));
  return [...new Set(files)];
}

const isRecord = (v) => v && typeof v === 'object' && !Array.isArray(v);
const validSeriesId = (v) => /^\d{1,30}$/.test(String(v || ''));

function seriesEntry(item, { favorite = false, now }) {
  const total = Number(item.episode_count) || Number(item.total) || 0;
  const episodeIndex = Math.max(1, Math.floor(Number(item.episode_index) || 1));
  return {
    series_id: String(item.series_id),
    series_title: item.series_title || '未命名短剧',
    cover: item.cover || '',
    total,
    content_type: '',
    web_accessible_episodes: null,
    // 旧数据只有当前集 vid；登记一集占位，打开时由分集接口补全全集。
    episodes: item.vid
      ? [{ vid: String(item.vid), vid_index: episodeIndex, title: '', cover: item.cover || '', content_type: '', web_available: null, locked: false }]
      : [],
    updatedAt: Number(item.updated_at) || now,
    dismissed: false,
    forgotten: false,
    migratedFromLegacy: true,
    ...(favorite ? { favorite: true } : {}),
  };
}

/** 纯转换：旧 user_data -> { playback, series, settingsPatch, counts }。 */
function convertLegacyData(legacy, { now = Date.now() } = {}) {
  const playback = {};
  const seriesById = new Map();
  const history = isRecord(legacy?.history) ? legacy.history : {};
  const favorites = isRecord(legacy?.favorites) ? legacy.favorites : {};
  let historyCount = 0;
  let favoriteCount = 0;

  for (const item of Object.values(history)) {
    if (!isRecord(item) || !validSeriesId(item.series_id)) continue;
    const sid = String(item.series_id);
    // 旧版 episode_index 为 1 基（storeService 校验 >=1），与新底座 vid_index 一致。
    const vidIndex = Math.max(1, Math.floor(Number(item.episode_index) || 1));
    const knownTotal = Math.max(Number(item.episode_count) || Number(item.total) || 0, vidIndex);
    playback[sid] = {
      vid_index: vidIndex,
      currentTime: Math.max(0, Number(item.position_sec) || 0),
      updatedAt: Number(item.updated_at) || now,
      watched: true,
      knownTotal,
      acknowledgedTotal: knownTotal,
      ...(item.vid ? { legacyVid: String(item.vid) } : {}),
      ...(Number(item.duration_sec) > 0 ? { legacyDurationSec: Number(item.duration_sec) } : {}),
    };
    seriesById.set(sid, seriesEntry(item, { now }));
    historyCount++;
  }

  const migratedFavorites = [];
  for (const item of Object.values(favorites)) {
    if (!isRecord(item) || !validSeriesId(item.series_id)) continue;
    const sid = String(item.series_id);
    migratedFavorites.push(sid);
    const existing = seriesById.get(sid);
    if (existing) {
      existing.favorite = true;
      if (!existing.total && Number(item.episode_count) > 0) existing.total = Number(item.episode_count);
    } else {
      seriesById.set(sid, seriesEntry(item, { favorite: true, now }));
    }
    favoriteCount++;
  }

  const preferences = isRecord(legacy?.preferences) ? legacy.preferences : {};
  const settingsPatch = {};
  if (typeof preferences.lightsOff === 'boolean') settingsPatch.lights_off_mode = preferences.lightsOff;
  if (typeof preferences.background_compat_transcode === 'boolean') {
    settingsPatch.background_compat_transcode = preferences.background_compat_transcode;
  }
  // 新底座无「弹幕开关」设置键，只有 show_danmaku_controls（关=隐藏并停用弹幕）；
  // 仅在旧版明确关弹幕时映射，开启时保持新底座默认。
  if (preferences.danmakuEnabled === false) settingsPatch.show_danmaku_controls = false;
  // 其余偏好（音量/静音/倍速/弹幕样式/画面模式等）新底座由渲染层本地状态管理、
  // 无 settings 对应键，原样保留在 legacy_preferences 供后续接线，不丢数据。
  const unmapped = { ...preferences };
  delete unmapped.lightsOff;
  delete unmapped.background_compat_transcode;
  if (Object.keys(unmapped).length) settingsPatch.legacy_preferences = unmapped;
  // 新底座无本地收藏存储（收藏走红果账号官方收藏夹）：收藏剧进剧库 series
  // 并标 favorite，同时在 settings 留 migrated_favorites 列表。
  if (migratedFavorites.length) settingsPatch.migrated_favorites = migratedFavorites;
  const searchHistory = Array.isArray(legacy?.searchHistory)
    ? [...new Set(legacy.searchHistory.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, 12)
    : [];
  // 新底座搜索历史在渲染层 localStorage，主进程先落 settings，
  // 渲染层首次读 settings 时播种（见 src/searchHistory.js seedSearchHistory）。
  if (searchHistory.length) settingsPatch.migrated_search_history = searchHistory;

  return {
    playback,
    series: [...seriesById.values()],
    settingsPatch,
    counts: { history: historyCount, favorites: favoriteCount, searchHistory: searchHistory.length },
  };
}

/**
 * 执行迁移。store 需提供 getSettings/saveSettings/getSeries/saveSeries/
 * getPlayback/savePlayback（src/store.js）。任何失败都只记日志、返回结果，
 * 不抛错阻断启动。
 */
function runLegacyMigration({ store, env, userDataDir, appDataDir, execDir, log = console, now = Date.now() }) {
  try {
    const savedSettings = store.getSettings() || {};
    if (savedSettings.legacy_migration?.version >= MIGRATION_VERSION) {
      return { status: 'already-migrated' };
    }
    const candidates = candidateLegacyFiles({ env, userDataDir, appDataDir, execDir });
    let legacy = null;
    let source = '';
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (isRecord(parsed) && (isRecord(parsed.history) || isRecord(parsed.favorites))) {
          legacy = parsed;
          source = file;
          break;
        }
      } catch (error) {
        log.warn?.(`[LegacyMigration] 旧数据读取失败 ${file}: ${error.message}`);
      }
    }
    if (!legacy) return { status: 'no-legacy-data' };

    const { playback, series, settingsPatch, counts } = convertLegacyData(legacy, { now });

    // playback：已有更新的记录不回退。
    const currentPlayback = store.getPlayback() || {};
    let playbackImported = 0;
    for (const [sid, record] of Object.entries(playback)) {
      const existing = currentPlayback[sid];
      if (!existing || (record.updatedAt || 0) > (existing.updatedAt || 0)) {
        currentPlayback[sid] = { ...existing, ...record };
        playbackImported++;
      }
    }
    if (playbackImported) store.savePlayback(currentPlayback);

    // series：按 id 合并，已有条目只补标题/封面/收藏标记，不冲掉分集。
    const currentSeries = Array.isArray(store.getSeries()) ? store.getSeries() : [];
    const byId = new Map(currentSeries.map((s) => [String(s.series_id), s]));
    let seriesImported = 0;
    for (const entry of series) {
      const existing = byId.get(entry.series_id);
      if (!existing) {
        currentSeries.unshift(entry);
        byId.set(entry.series_id, entry);
        seriesImported++;
      } else {
        if (!existing.series_title && entry.series_title) existing.series_title = entry.series_title;
        if (!existing.cover && entry.cover) existing.cover = entry.cover;
        if (entry.favorite) existing.favorite = true;
      }
    }
    if (seriesImported || series.some((e) => e.favorite)) store.saveSeries(currentSeries);

    // settings：不覆盖用户已在新底座改过的值。
    const nextSettings = { ...savedSettings };
    delete nextSettings.proxy_password_set;
    delete nextSettings.proxy_password_warning;
    for (const [key, value] of Object.entries(settingsPatch)) {
      if (!Object.prototype.hasOwnProperty.call(nextSettings, key)) nextSettings[key] = value;
    }
    nextSettings.legacy_migration = { version: MIGRATION_VERSION, at: now, source, counts };
    store.saveSettings(nextSettings);

    log.log?.(`[LegacyMigration] 已导入旧版数据：历史 ${counts.history} 部、收藏 ${counts.favorites} 部、`
      + `搜索历史 ${counts.searchHistory} 条（playback 新增 ${playbackImported}、剧库新增 ${seriesImported}），来源 ${source}`);
    return { status: 'migrated', counts, playbackImported, seriesImported, source };
  } catch (error) {
    log.warn?.(`[LegacyMigration] 迁移失败，已跳过（不影响启动）: ${error.message}`);
    return { status: 'failed', error: error.message };
  }
}

module.exports = { candidateLegacyFiles, convertLegacyData, runLegacyMigration, MIGRATION_VERSION };
