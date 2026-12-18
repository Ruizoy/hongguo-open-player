// SPDX-License-Identifier: GPL-3.0-only
'use strict';

// openhongguo community-SDK source channel.
//
// Adapted from jackotom/hongguo-drama v8.3 (src/native/openhongguo-source.js,
// GPL-3.0), where this channel leads the fetch ladder. Here it is wired into
// app-source's fetchAppPlayUrl as the fallback that engages when every App
// API rung returns an empty response (the failure mode behind the client's
// "上游接口返回空响应" message), and — once it has succeeded — as the
// preferred first channel for a short window so subsequent episodes do not
// pay the dead ladder's latency again.
//
// Since v1.0.2 it also serves the episode list: following jackotom v8.5's
// fix for the website's shrunken, obfuscated vid_list (upstream #217),
// hongguo.js fetchEpisodeList tries this module's getSeriesBatch-based
// list() first and only then falls back to the website page and the old
// preload API.
//
// Differences from the upstream adaptation:
// - The anonymous-device profile lives next to this app's own data
//   (HONGGUO_DATA_DIR or <repo>/data), not in the Electron userData folder.
// - The axios transport leaves decompression on: behind HTTP proxies that
//   re-encode responses, handing the SDK still-encoded bytes makes it fail
//   with "unsupported content encoding"; axios-decompressed bytes parse fine
//   both through such proxies and on direct connections.
// - Candidates are emitted in this app's variant shape
//   ({ url, contentKey, codec, source, vid, userAgent, quality, width,
//   height }) and honour the caller's codec policy (allowHevc /
//   allowBytevc2 / allowHevcTranscode), mirroring parseEntryPlayInfo.

const path = require('node:path');
const axios = require('axios');
const { normalizeDownloadQuality } = require('./download-quality');
const { isPublicMediaUrl } = require('./web-media-guard');

const ANONYMOUS_LIMIT_COOLDOWN_MS = 60_000;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason || Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ERR_CANCELED' });
  }
}

function profilePath() {
  const dataDir = process.env.HONGGUO_DATA_DIR || path.join(__dirname, '../../../data');
  return path.join(dataDir, 'openhongguo', 'anonymous.json');
}

function createLazyClient({
  loadSdk = () => import('openhongguo'),
  createTransport = axiosTransport,
  getProfilePath = profilePath,
} = {}) {
  let pending = null;
  return async () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(loadSdk)
        .then(({ createClient, fileProfileStore }) => createClient({
          profile: fileProfileStore(getProfilePath()),
          transport: createTransport(),
          retryAttempts: 1,
          deviceResets: 0,
          timeoutMs: 15000,
        }))
        .catch(error => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };
}

const defaultClient = createLazyClient();

function axiosTransport({ request = axios, timeout = 15000 } = {}) {
  return async req => {
    const response = await request({
      method: req.method || 'GET',
      url: req.url,
      headers: req.headers,
      ...(req.body?.length ? { data: Buffer.from(req.body) } : {}),
      responseType: 'arraybuffer',
      responseEncoding: null,
      transformResponse: [data => data],
      maxContentLength: 8 * 1024 * 1024,
      maxRedirects: 5,
      timeout,
      validateStatus: () => true,
    });
    const headers = {};
    const cookies = {};
    for (const [name, raw] of Object.entries(response.headers || {})) {
      if (name === 'set-cookie') {
        for (const line of Array.isArray(raw) ? raw : [raw]) {
          const pair = String(line || '').split(';', 1)[0];
          const index = pair.indexOf('=');
          if (index > 0) cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
        }
      } else if (name !== 'cookie' && raw !== undefined) {
        headers[name] = Array.isArray(raw) ? String(raw[0]) : String(raw);
      }
    }
    return {
      status: Number(response.status) || 0,
      headers,
      cookies,
      body: new Uint8Array(Buffer.from(response.data || [])),
    };
  };
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason || Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ERR_CANCELED' }));
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}

function streamPixels(stream) {
  const pair = [stream?.width, stream?.height].map(Number);
  return pair.every(value => Number.isFinite(value) && value > 0) ? Math.min(...pair) : 0;
}

function selectStreams(playback, quality, allowLowerQuality) {
  const requested = normalizeDownloadQuality(quality);
  const target = requested === 'auto' ? 0 : Number(String(requested).replace(/\D/g, '')) || 0;
  const rows = (Array.isArray(playback?.streams) ? playback.streams : [])
    .filter(stream => stream && (stream.url || stream.backup_url) && !stream.dash)
    .map(stream => {
      const codec = String(stream.codec || '').toLowerCase();
      return {
        stream,
        pixels: streamPixels(stream),
        codec,
        safeUrls: [stream.url, stream.backup_url].filter(url => isPublicMediaUrl(url)),
        codecRank: ['h264', 'avc', 'avc1'].includes(codec) ? 0
          : ['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(codec) ? 1 : 9,
      };
    })
    .filter(row => row.codecRank < 9 && row.safeUrls.length > 0)
    .filter(row => requested === 'auto' || allowLowerQuality || !target || row.pixels >= target)
    .sort((a, b) => {
      if (requested === 'auto') {
        return a.codecRank - b.codecRank || b.pixels - a.pixels || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
      }
      const aMeets = !target || a.pixels >= target;
      const bMeets = !target || b.pixels >= target;
      if (aMeets !== bMeets) return Number(bMeets) - Number(aMeets);
      return (aMeets ? a.pixels - b.pixels : b.pixels - a.pixels)
        || a.codecRank - b.codecRank
        || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
    });
  if (!rows.length && requested !== 'auto' && !allowLowerQuality) {
    throw Object.assign(new Error(`本集暂无满足 ${requested} 的 openhongguo 片源，未降级`), {
      code: 'QUALITY_UNAVAILABLE', quality: requested,
    });
  }
  if (requested === 'auto' && !allowLowerQuality) {
    const best = rows[0]?.pixels || 0;
    return rows.filter(row => row.pixels === best);
  }
  return rows;
}

function variantCodec(codec) {
  const value = String(codec || '').toLowerCase();
  if (['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(value)) return 'hevc';
  if (value === 'bytevc2' || value === 'bvc2') return 'bytevc2';
  return value;
}

function codecAccepted(codec, options) {
  if (codec === 'hevc') {
    return options.allowHevc !== false
      || (options.allowBytevc2 === true && options.allowHevcTranscode === true);
  }
  if (codec === 'bytevc2') return options.allowBytevc2 === true;
  return true;
}

function candidateFrom(stream, playback, contentKey, vid) {
  const urls = [stream.url, stream.backup_url].filter(url => isPublicMediaUrl(url));
  const codec = variantCodec(stream.codec);
  return urls.map(url => ({
    url,
    contentKey: contentKey || null,
    codec,
    source: 'openhongguo',
    vid: String(playback.episode_id || vid),
    quality: stream.definition || stream.quality || '',
    width: Number(stream.width) || undefined,
    height: Number(stream.height) || undefined,
    userAgent: 'okhttp/4.12.0',
  }));
}

function episodeContentType(value, fallback = '1004') {
  const normalized = String(value ?? '');
  return ['1001', '1004'].includes(normalized) ? normalized : fallback;
}

function safeCoverUrl(value) {
  const url = String(value || '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

function createOpenhongguoSource({
  getClient = defaultClient,
  now = Date.now,
  anonymousLimitCooldownMs = ANONYMOUS_LIMIT_COOLDOWN_MS,
} = {}) {
  let anonymousLimitedUntil = 0;
  const noteFailure = error => {
    if (error?.code === 'ANONYMOUS_LIMITED') anonymousLimitedUntil = now() + anonymousLimitCooldownMs;
    return error;
  };
  async function resolve(vid, options = {}) {
    throwIfAborted(options.signal);
    if (now() < anonymousLimitedUntil) {
      throw Object.assign(new Error('openhongguo 匿名设备暂时受限，已跳过本次请求'), {
        code: 'ANONYMOUS_LIMITED',
        cooldown: true,
      });
    }
    const client = await withAbort(getClient(), options.signal);
    let result;
    try {
      result = await withAbort(client.resolvePlayback(String(vid)), options.signal);
    } catch (error) {
      throwIfAborted(options.signal);
      noteFailure(error);
      if (error?.code === 'DEVICE_REJECTED' && typeof client.resetDevice === 'function') {
        await withAbort(client.resetDevice(), options.signal).catch(() => {});
        try {
          result = await withAbort(client.resolvePlayback(String(vid)), options.signal);
        } catch (retryError) {
          throw noteFailure(retryError);
        }
      } else throw error;
    }
    const playback = result?.playback;
    if (!playback || !Array.isArray(playback.streams) || !playback.streams.length) {
      throw Object.assign(new Error('openhongguo 未返回可播放片源'), { code: 'MISSING_MODEL' });
    }
    const contentKey = result.contentKey?.key || '';
    if (playback.protected && !/^[a-f0-9]{32}$/i.test(contentKey)) {
      throw Object.assign(new Error('openhongguo 未返回有效内容密钥'), { code: 'INVALID_RESPONSE' });
    }
    const rows = selectStreams(playback, options.quality, options.allowLowerQuality === true)
      .filter(row => codecAccepted(variantCodec(row.stream.codec), options));
    if (!rows.length) {
      throw Object.assign(new Error('openhongguo 片源编码不受当前播放设置支持'), { code: 'MISSING_MODEL' });
    }
    const candidates = rows.flatMap(row => candidateFrom(row.stream, playback, contentKey || null, vid));
    if (!candidates.length) throw Object.assign(new Error('openhongguo 未返回有效视频地址'), { code: 'MISSING_MODEL' });
    return { ...candidates[0], variants: candidates, duration: Number(playback.duration_seconds) || 0 };
  }

  async function list(seriesId, options = {}) {
    throwIfAborted(options.signal);
    const sid = String(seriesId);
    if (!/^\d{1,30}$/.test(sid)) throw Object.assign(new Error('红果剧集编号无效'), { code: 'INVALID_OPTIONS' });
    // 冷却闸门（jackotom 9.8）：匿名受限后 60 秒内不再真发请求，
    // 否则每次进剧都刷新受限窗口；直接抛错让上层走 App 详情等回退路。
    if (now() < anonymousLimitedUntil) {
      throw Object.assign(new Error('openhongguo 匿名设备暂时受限，已跳过本次请求'), {
        code: 'ANONYMOUS_LIMITED',
        cooldown: true,
      });
    }
    const client = await withAbort(getClient(), options.signal);
    let details;
    try {
      details = await withAbort(client.getSeriesBatch([sid]), options.signal);
    } catch (error) {
      throwIfAborted(options.signal);
      noteFailure(error);
      if (error?.code === 'DEVICE_REJECTED' && typeof client.resetDevice === 'function') {
        await withAbort(client.resetDevice(), options.signal).catch(() => {});
        throwIfAborted(options.signal);
        try {
          details = await withAbort(client.getSeriesBatch([sid]), options.signal);
        } catch (retryError) {
          throw noteFailure(retryError);
        }
      } else throw error;
    }
    const detail = Array.isArray(details) ? details[0] : null;
    const series = detail?.series;
    const rows = Array.isArray(detail?.episodes) ? detail.episodes : [];
    if (String(series?.id || '') !== sid || !rows.length) {
      throw Object.assign(new Error('openhongguo 未返回完整分集'), { code: 'INVALID_RESPONSE' });
    }
    const requestedContentType = episodeContentType(options.content_type || options.contentType, '');
    const seriesContentType = episodeContentType(series?.content_type, '');
    const seriesCover = safeCoverUrl(series.cover_url);
    const episodes = rows.map((item, index) => {
      const vid = String(item?.id || '');
      if (!/^\d{1,30}$/.test(vid) || String(item?.series_id || '') !== sid) {
        throw Object.assign(new Error('openhongguo 分集数据异常'), { code: 'INVALID_RESPONSE' });
      }
      const contentType = requestedContentType || episodeContentType(item?.content_type, seriesContentType || '1004');
      return {
        vid,
        vid_index: Number(item.number) > 0 ? Number(item.number) : index + 1,
        title: item.title || '',
        series_id: sid,
        series_title: series.title || '未命名短剧',
        cover: safeCoverUrl(item.cover_url) || seriesCover,
        content_type: contentType,
        web_available: null,
        locked: item.playable === false,
      };
    }).sort((a, b) => a.vid_index - b.vid_index);
    if (new Set(episodes.map(item => item.vid)).size !== episodes.length
        || Number(series.episode_count) > episodes.length) {
      throw Object.assign(new Error('openhongguo 分集列表不完整'), { code: 'INVALID_RESPONSE' });
    }
    const topContentType = requestedContentType || seriesContentType || episodes[0]?.content_type || '1004';
    return {
      series_id: sid,
      series_title: series.title || '未命名短剧',
      cover: seriesCover || (episodes[0] && episodes[0].cover) || '',
      description: series.description || '',
      content_type: topContentType,
      total: episodes.length,
      web_accessible_episodes: null,
      episodes,
      source: 'openhongguo',
    };
  }

  async function resetDevice(options = {}) {
    throwIfAborted(options.signal);
    const client = await withAbort(getClient(), options.signal);
    if (typeof client.resetDevice !== 'function') return false;
    await withAbort(client.resetDevice(), options.signal);
    anonymousLimitedUntil = 0;
    return true;
  }

  return { resolve, list, resetDevice };
}

const provider = createOpenhongguoSource();
module.exports = {
  profilePath,
  axiosTransport,
  createLazyClient,
  selectStreams,
  candidateFrom,
  createOpenhongguoSource,
  fetchOpenhongguoPlayInfo: (...args) => provider.resolve(...args),
  fetchEpisodeList: (...args) => provider.list(...args),
  resetOpenhongguoDevice: (...args) => provider.resetDevice(...args),
};
