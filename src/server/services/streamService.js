// SPDX-License-Identifier: GPL-3.0-only
const axios = require('axios');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const rangeMedia = require('./rangeMedia');
const appSource = require('../native/app-source');
const { decryptMp4Buffer } = require('../native/hongguo');
const { transcodeBytevc2, streamBytevc2, supportsHevcDecoder } = require('../native/bytevc2-transcode');
const { createCompatQueue } = require('../native/compat-queue');
const { normalizeDownloadQuality } = require('../native/download-quality');
const { webMediaRequestOptions } = require('../native/web-media-guard');
const logger = require('./logger');

class StreamService {
  constructor(options = {}) {
    const { requestOptions = webMediaRequestOptions, transcode = transcodeBytevc2, progressiveTranscode = streamBytevc2 } = options;
    this.requestOptions = requestOptions;
    this.transcode = transcode;
    this.progressiveTranscode = progressiveTranscode;
    this.hasCustomTranscoder = Boolean(options.transcode || options.progressiveTranscode);
    // 内存 LRU 缓存：vid -> { buffer, size, timestamp }
    this.cache = new Map();
    this.fragmentCache = new Map();
    this.maxCacheBytes = 128 * 1024 * 1024;
    this.maxCacheCount = 15; // 保持最近播放的 15 集，约 100MB 内存占用
    // 正在下载解密中的 Promise 映射，避免并发 Range 请求重复下载
    this.inFlight = new Map();
    this.prefetchTimers = new Map();
    this.queue = [];
    this.activeJob = null;
    this.maxPending = 8;
    this.plans = new Map();
    this.maxPlanBytes = 32 * 1024 * 1024;
    this.activeStreams = 0;
    this.waitingStreams = [];
    this.streamControllers = new Set();
    this.consumedRefreshes = new Map();
    // 单槽转码队列（移植自上游 v9.0 compat-queue）：同一时间只跑一个 FFmpeg
    // 转码，前台请求优先插队，进行中的转码绝不重启。注入点仅供单测替换。
    this.compatQueue = options.compatQueue || createCompatQueue();
    // 后台预转码开关（偏好设置 background_compat_transcode，默认开）：
    // 看当前集时，后台把后续 2 集提前解密/转码好，切集直接命中缓存秒开。
    this.backgroundPrefetchEnabled = options.backgroundPrefetchEnabled !== false;
    // 磁盘转码缓存（移植自上游 PR #259「起播和预取优先复用已校验的本地转码
    // 缓存」）：转码产物落盘，重启后起播/预取先校验（元数据匹配 + 大小 +
    // SHA-256 + MP4 ftyp）再复用，任一不符就删掉回退原有取源转码路径。
    // 只存转码产物，不存普通解密片源；总容量封顶、按修改时间淘汰最旧。
    this.transcodeCacheDir = options.transcodeCacheDir === null ? null
      : options.transcodeCacheDir || (process.env.NODE_ENV === 'test' ? null
        : path.join(process.env.HONGGUO_DATA_DIR || path.join(__dirname, '../../../data'), 'transcode-cache'));
    this.transcodeCacheMaxBytes = options.transcodeCacheMaxBytes || 512 * 1024 * 1024;
  }

  diskTranscodePaths(key) {
    const name = crypto.createHash('sha256').update(String(key)).digest('hex');
    return {
      file: path.join(this.transcodeCacheDir, `${name}.mp4`),
      meta: path.join(this.transcodeCacheDir, `${name}.json`)
    };
  }

  // 同步存在性检查（预取调度用）：只看文件在不在，完整校验在真正读取时做。
  hasDiskTranscode(key) {
    if (!this.transcodeCacheDir) return false;
    try {
      const { file, meta } = this.diskTranscodePaths(key);
      return fs.existsSync(file) && fs.existsSync(meta);
    } catch { return false; }
  }

  async readDiskTranscode(key, { vid, quality, allowHevc } = {}) {
    if (!this.transcodeCacheDir) return null;
    const { file, meta } = this.diskTranscodePaths(key);
    try {
      const info = JSON.parse(await fs.promises.readFile(meta, 'utf8'));
      if (info.version !== 1 || String(info.vid) !== String(vid) || info.quality !== quality
        || Boolean(info.allowHevc) !== Boolean(allowHevc) || !(info.size > 0)) throw new Error('meta mismatch');
      const buffer = await fs.promises.readFile(file);
      if (buffer.length !== info.size) throw new Error('size mismatch');
      if (buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') throw new Error('not mp4');
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      if (sha256 !== info.sha256) throw new Error('hash mismatch');
      logger.info('StreamService', `[TranscodeCache] 命中已校验磁盘转码缓存: vid=${vid}, ${buffer.length} 字节`);
      return buffer;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn('StreamService', `[TranscodeCache] 磁盘转码缓存校验失败，回退重新转码: vid=${vid}, 原因=${error.message}`);
        await Promise.allSettled([fs.promises.rm(file, { force: true }), fs.promises.rm(meta, { force: true })]);
      }
      return null;
    }
  }

  async writeDiskTranscode(key, buffer, { vid, quality, allowHevc } = {}) {
    // 只落盘真正的 MP4 产物（渐进分片等非完整文件不进磁盘缓存）
    if (!this.transcodeCacheDir || !buffer?.length || buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') return;
    const { file, meta } = this.diskTranscodePaths(key);
    try {
      await fs.promises.mkdir(this.transcodeCacheDir, { recursive: true });
      const tmp = `${file}.${crypto.randomUUID()}.tmp`;
      await fs.promises.writeFile(tmp, buffer, { mode: 0o600 });
      await fs.promises.rename(tmp, file);
      await fs.promises.writeFile(meta, JSON.stringify({
        version: 1, vid: String(vid), quality, allowHevc: Boolean(allowHevc),
        size: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        createdAt: Date.now()
      }), { mode: 0o600 });
      await this.pruneDiskTranscode();
    } catch (error) {
      logger.warn('StreamService', `[TranscodeCache] 磁盘转码缓存写入失败（忽略）: vid=${vid}, 原因=${error.message}`);
    }
  }

  async pruneDiskTranscode() {
    if (!this.transcodeCacheDir) return;
    try {
      const names = (await fs.promises.readdir(this.transcodeCacheDir)).filter(name => name.endsWith('.mp4'));
      const entries = [];
      let total = 0;
      for (const name of names) {
        const stat = await fs.promises.stat(path.join(this.transcodeCacheDir, name)).catch(() => null);
        if (!stat) continue;
        entries.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
        total += stat.size;
      }
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      while (total > this.transcodeCacheMaxBytes && entries.length) {
        const oldest = entries.shift();
        total -= oldest.size;
        await Promise.allSettled([
          fs.promises.rm(path.join(this.transcodeCacheDir, oldest.name), { force: true }),
          fs.promises.rm(path.join(this.transcodeCacheDir, oldest.name.replace(/\.mp4$/, '.json')), { force: true })
        ]);
      }
    } catch { /* 清理失败不影响播放 */ }
  }

  async deleteDiskTranscode(key) {
    if (!this.transcodeCacheDir) return;
    const { file, meta } = this.diskTranscodePaths(key);
    await Promise.allSettled([fs.promises.rm(file, { force: true }), fs.promises.rm(meta, { force: true })]);
  }

  /**
   * 后台预转码开关（偏好设置 background_compat_transcode 变化时由 server/index 同步）。
   */
  setBackgroundPrefetchEnabled(enabled) {
    this.backgroundPrefetchEnabled = enabled !== false;
  }

  /**
   * 并发分片加速拉取：突破字节 CDN 单连接 256KB/s 限速，多连接跑满本地带宽 (1~1.5秒拉取整集)
   */
  async downloadWithParallelRanges(url, userAgent, timeoutMs = 20000, signal = null) {
    const headers = {
      'User-Agent': userAgent || 'com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)',
      'Accept-Encoding': 'identity'
    };

    const guarded = { ...this.requestOptions(url), maxRedirects: 0 };
    const fragments = new AbortController();
    const transferSignal = signal ? AbortSignal.any([signal, fragments.signal]) : fragments.signal;
    const tasks = [];
    try {
      // 探测文件大小
      const probe = await axios.get(url, {
        ...guarded,
        headers: { ...headers, Range: 'bytes=0-0' },
        timeout: 4000,
        responseType: 'arraybuffer',
        maxContentLength: 64 * 1024 * 1024,
        signal
      });

      const rangeHeader = probe.headers['content-range'];
      if (!rangeHeader) {
        if (probe.status === 200) return Buffer.from(probe.data);
        throw new Error('Invalid range probe');
      }

      const total = parseInt(rangeHeader.split('/')[1], 10);
      if (!Number.isSafeInteger(total) || total <= 0 || total > 64 * 1024 * 1024) {
        if (probe.status === 200) return Buffer.from(probe.data);
        throw new Error('Invalid range probe');
      }

      // 并发 6~8 个连接分段下载
      const concurrency = Math.min(total, 8, Math.max(4, Math.ceil(total / (1024 * 1024))));
      const chunkSize = Math.ceil(total / concurrency);

      for (let i = 0; i < concurrency; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize - 1, total - 1);
        if (start > end) break;
        tasks.push(
          axios.get(url, {
            ...guarded,
            responseType: 'arraybuffer',
            headers: { ...headers, Range: `bytes=${start}-${end}` },
            maxContentLength: 64 * 1024 * 1024,
            timeout: timeoutMs,
            signal: transferSignal
          }).then(r => {
            const chunk = Buffer.from(r.data);
            if (r.status !== 206 || r.headers['content-range'] !== `bytes ${start}-${end}/${total}` || chunk.length !== end - start + 1) {
              throw new Error('Invalid media range response');
            }
            return chunk;
          })
        );
      }

      const chunks = await Promise.all(tasks);
      return Buffer.concat(chunks);
    } catch (e) {
      fragments.abort();
      await Promise.allSettled(tasks);
      if (signal && signal.aborted) throw e;
      // 兜底降级为普通全量下载
      const fallback = await axios.get(url, { ...guarded, responseType: 'arraybuffer', headers, timeout: timeoutMs, maxContentLength: 64 * 1024 * 1024, signal });
      return Buffer.from(fallback.data);
    }
  }

  /**
   * CDN 智能排序：在保持编码（H.264/HEVC）与画质层级的前提下，在同一层级内将受限速的 v9-reading-video 节点降权
   */
  sortVariantsByCdnPriority(variants) {
    if (!Array.isArray(variants) || variants.length <= 1) return variants ? variants.slice() : [];

    const tierKey = (v) => {
      const codec = String(v?.codec || '').toLowerCase();
      const quality = String(v?.quality || '').toLowerCase();
      const width = Number(v?.width || 0);
      const height = Number(v?.height || 0);
      return `${codec}:${quality}:${width}x${height}`;
    };

    const tierOrder = [];
    const tierMap = new Map();
    for (const v of variants) {
      const key = tierKey(v);
      if (!tierMap.has(key)) {
        tierMap.set(key, []);
        tierOrder.push(key);
      }
      tierMap.get(key).push(v);
    }

    const result = [];
    for (const key of tierOrder) {
      const group = tierMap.get(key);
      const normal = [];
      const throttled = [];
      for (const v of group) {
        if (/v9-reading-video/i.test(v?.url || '')) {
          throttled.push(v);
        } else {
          normal.push(v);
        }
      }
      result.push(...normal, ...throttled);
    }
    return result;
  }

  /**
   * 智能下载：排序边缘 CDN 节点并支持 1.5s 备用节点竞速，解决个别主域名 (如 v9-reading-video) 限速 30 秒卡顿问题
   */
  async downloadFastestMedia(variants, defaultVariant, timeoutMs = 25000, signal) {
    const list = Array.isArray(variants) && variants.length > 0 ? variants : [defaultVariant];
    // 智能排序：在保持编码与画质层级的前提下，优先排除同层级受限速的节点
    const sorted = this.sortVariantsByCdnPriority(list);

    const abortControllers = sorted.map(() => new AbortController());

    const fetchOne = async (variant, index) => {
      const controller = abortControllers[index];
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const host = new URL(variant.url).hostname;
      const t0 = Date.now();
      const buffer = await this.downloadWithParallelRanges(variant.url, variant.userAgent, timeoutMs, combined);
      const duration = Date.now() - t0;
      const speed = (buffer.length / 1024 / 1024 / Math.max(0.001, duration / 1000)).toFixed(2);
      logger.info('StreamService', `⚡ 并发分片加速从 [${host}] 下载完毕: ${buffer.length} 字节, 耗时 ${duration}ms, 平均速率: ${speed} MB/s`);
      return { buffer, variant };
    };

    if (sorted.length === 1) {
      return await fetchOne(sorted[0], 0);
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let next = 0;
      let failures = 0;
      let running = 0;
      let timer;
      const launch = () => {
        if (settled || next >= sorted.length || running >= 2) return;
        if (signal?.aborted) { settled = true; clearTimeout(timer); reject(signal.reason); return; }
        running++;
        const index = next++;
        clearTimeout(timer);
        if (next < sorted.length) timer = setTimeout(launch, 1200);
        fetchOne(sorted[index], index).then(result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          abortControllers.forEach((controller, i) => { if (i !== index) controller.abort(); });
          resolve(result);
        }).catch(error => {
          if (settled) return;
          failures++;
          running--;
          if (failures === sorted.length) {
            settled = true;
            clearTimeout(timer);
            reject(error);
          } else {
            // A failed source should not delay the next available candidate.
            launch();
          }
        });
      };
      launch();
    });
  }

  cacheKey(vid, quality = 'auto', allowHevc = true) {
    return `${vid}:${quality}${allowHevc ? '' : ':nohevc'}`;
  }

  canTranscodeHevc() {
    return this.hasCustomTranscoder || supportsHevcDecoder();
  }

  needsTranscode(codec, allowHevc = true) {
    if (codec === 'bytevc2') return true;
    if (allowHevc) return false;
    return typeof appSource.isHevcCodec === 'function'
      ? appSource.isHevcCodec(codec)
      : ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'].includes(String(codec || '').toLowerCase());
  }

  /**
   * 获取或解密得到指定 vid 的明文 MP4 Buffer
   */
  getDecryptedBuffer(vid, quality = 'auto', { signal, background = false, allowHevc = true } = {}) {
    quality = normalizeDownloadQuality(quality);
    const key = this.cacheKey(vid, quality, allowHevc);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.cache.has(key)) {
      const entry = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, entry);
      return Promise.resolve(entry.buffer);
    }
    let job = this.inFlight.get(key);
    if (job?.controller.signal.aborted) { this.inFlight.delete(key); job = null; }
    if (!job) {
      if (this.inFlight.size >= this.maxPending) return Promise.reject(Object.assign(new Error('播放请求过多，请稍后重试'), { status: 503 }));
      job = { key, vid: String(vid), quality, allowHevc, background, controller: new AbortController(), clients: new Set() };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      this.inFlight.set(key, job);
      this.queue.push(job);
    } else if (!background) job.background = false;
    const client = Symbol();
    job.clients.add(client);
    if (!background && this.activeJob?.background && this.activeJob !== job) this.activeJob.controller.abort(new Error('Prefetch superseded'));
    queueMicrotask(() => this.runNext());
    return new Promise((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener('abort', cancel);
        job.clients.delete(client);
      };
      const cancel = () => {
        release();
        if (!job.clients.size) job.controller.abort(signal.reason);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      job.promise.then(value => { release(); resolve(value); }, error => { release(); reject(error); });
    });
  }

  runNext() {
    if (this.activeJob) return;
    this.queue.sort((a, b) => Number(a.background) - Number(b.background));
    const job = this.queue.shift();
    if (!job) return;
    if (job.controller.signal.aborted) {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      job.reject(job.controller.signal.reason);
      this.runNext();
      return;
    }
    this.activeJob = job;
    this.loadBuffer(job.vid, job.quality, job.controller.signal, job.allowHevc, () => job.background).then(job.resolve, job.reject).finally(() => {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      this.activeJob = null;
      this.runNext();
    });
  }

  async loadBuffer(vid, quality, signal, allowHevc = true, isBackground = false) {
    const t0 = Date.now();
    // 起播/预取优先复用已校验的磁盘转码缓存（上游 PR #259），命中免取源免转码
    const diskBuffer = await this.readDiskTranscode(this.cacheKey(vid, quality, allowHevc), { vid, quality, allowHevc });
    if (diskBuffer) {
      signal.throwIfAborted();
      this.cache.set(this.cacheKey(vid, quality, allowHevc), { buffer: diskBuffer, size: diskBuffer.length });
      this.pruneCache();
      return diskBuffer;
    }
    logger.info('StreamService', `[Decrypt] 开始全量拉取并解密视频: vid=${vid}, quality=${quality}`);
    const playInfo = await appSource.fetchAppPlayUrl(vid, {
      quality,
      allowLowerQuality: true,
      allowBytevc2: true,
      allowHevc,
      allowHevcTranscode: this.canTranscodeHevc(),
      signal,
    });
    signal.throwIfAborted();
    if (!playInfo?.url) throw new Error('未获取到有效的视频流链接');
    const { buffer, variant } = await this.downloadFastestMedia(playInfo.variants, playInfo, 25000, signal);
    signal.throwIfAborted();
    const contentKey = variant.contentKey || playInfo.contentKey;
    const key = Buffer.isBuffer(contentKey) ? contentKey : Buffer.from(contentKey || '', 'hex');
    const tDecrypt = Date.now();
    const shouldTranscode = this.needsTranscode(variant.codec, allowHevc);
    // 转码走单槽优先级队列（上游 v9.0 机制）：前台请求优先插队，同一时间
    // 只跑一个 FFmpeg；isBackground 是 live 取值，同集后台任务被前台提权
    // （getDecryptedBuffer 里 job.background=false）后，排队时按前台算。
    // 被中止时优先抛出调用方的中止原因，保持原有的 superseded 语义。
    let decrypted;
    if (shouldTranscode) {
      const background = typeof isBackground === 'function' ? isBackground : () => !!isBackground;
      const releaseQueue = await this.compatQueue.acquire({
        signal,
        getPriority: () => (background() ? 1 : 2),
      }).catch(err => { if (signal?.aborted) throw signal.reason; throw err; });
      try {
        decrypted = await this.transcode(buffer, key, signal);
      } finally {
        releaseQueue();
      }
    } else {
      decrypted = decryptMp4Buffer(buffer, key);
    }
    logger.info('StreamService', `[Decrypt] 全集视频${shouldTranscode ? '转码' : '解密'}完成: vid=${vid}, 输入=${buffer.length} 字节, 输出=${decrypted.length} 字节, 耗时=${Date.now() - tDecrypt}ms, 总耗时=${Date.now() - t0}ms`);
    this.cache.set(this.cacheKey(vid, quality, allowHevc), { buffer: decrypted, size: decrypted.length });
    this.pruneCache();
    // 转码产物落盘供重启后复用（只存转码产物，普通解密不落盘）
    if (shouldTranscode) await this.writeDiskTranscode(this.cacheKey(vid, quality, allowHevc), decrypted, { vid, quality, allowHevc });
    return decrypted;
  }

  shutdown() {
    for (const waiter of [...this.waitingStreams]) waiter.finish(false);
    for (const timer of this.prefetchTimers.values()) clearTimeout(timer);
    this.prefetchTimers.clear();
    for (const job of this.inFlight.values()) job.controller.abort(new Error('Player stopped'));
    this.planPrefetch?.abort();
    for (const controller of this.streamControllers) controller.abort(new Error('Player stopped'));
    this.cache.clear();
    this.fragmentCache.clear();
    this.plans.clear();
    this.consumedRefreshes.clear();
  }

  /**
   * 预加载下一集 (Prefetch)
   */
  prefetch(vid, quality = 'auto', metadataOnly = false, minValidityMs = 0, nextVids = [], allowHevc = true) {
    if (!vid || !/^\d{1,30}$/.test(String(vid))) return;
    const key = this.cacheKey(vid, quality, allowHevc);
    if (metadataOnly && this.plans.get(key)?.expires > Date.now() + minValidityMs) return;
    if (this.cache.has(key) || this.inFlight.has(key) || this.prefetchTimers.has(key) || this.hasDiskTranscode(key)) return;
    // Range and HEAD probes must not create a timer for every browser request.
    if (this.prefetchTimers.size >= 2) {
      const oldest = this.prefetchTimers.keys().next().value;
      clearTimeout(this.prefetchTimers.get(oldest));
      this.prefetchTimers.delete(oldest);
    }
    const timer = setTimeout(() => {
      this.prefetchTimers.delete(key);
      if (metadataOnly) {
        const controller = new AbortController();
        this.planPrefetch = controller;
        this.getStreamingPlan(String(vid), quality, controller.signal, minValidityMs, nextVids, false, allowHevc).then(() => {
          logger.info('StreamService', `[Prefetch] 成功预热下一集流分片元数据: vid=${vid}`);
        }).catch(error => {
          if (!controller.signal.aborted) logger.warn('StreamService', `[Prefetch] 下一集元数据预热失败: ${error.message}`);
        }).finally(() => { if (this.planPrefetch === controller) this.planPrefetch = null; });
        return;
      }
      // 全量预解密会与正在播放的流抢带宽，仅在空闲时进行；分片计划预热很轻量，不受此限。
      if (this.activeStreams || (this.activeJob && !this.activeJob.background)) return;
      this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
        logger.info('StreamService', `[Prefetch] 成功后台预解密下一集视频: vid=${vid}`);
      }).catch(err => {
        logger.warn('StreamService', `[Prefetch] 预加载分集 ${vid} 失败: ${err.message}`);
      });
    }, 1500);
    timer.unref?.();
    this.prefetchTimers.set(key, timer);
  }

  /**
   * 后台预转码下一集：当前集走了转码兜底（本机解不了该编码）时，提前把下一集整集
   * 转好放进缓冲缓存，切换时直接命中缓存秒开。不像全量预解密那样等空闲——它就是
   * 要在播放期间运行；但与前台转码任务互斥（有前台任务时跳过，避免抢 CPU）。
   */
  prefetchTranscode(vid, quality = 'auto', allowHevc = false) {
    if (!vid || !/^\d{1,30}$/.test(String(vid))) return;
    const key = this.cacheKey(vid, quality, allowHevc);
    if (this.cache.has(key) || this.inFlight.has(key) || this.hasDiskTranscode(key)) return;
    if (this.activeJob && !this.activeJob.background) return;
    this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
      logger.info('StreamService', `[Prefetch] 成功后台预转码下一集: vid=${vid}`);
    }).catch(err => {
      logger.warn('StreamService', `[Prefetch] 预转码分集 ${vid} 失败: ${err.message}`);
    });
  }

  /**
   * 后台预取后续分集（移植自上游 v9.0 的后台预转码 + 缓存后续 2 集）：
   * 当前集开始播放时，对后续 2 集各做一次分片计划预热；计划建不出来（该集
   * 要整集解密/转码才能播，如 ByteVC2）就再走后台整集预解密/预转码，
   * 把结果放进缓冲缓存。切集时：已转好的直接命中缓存秒开；正在转的由
   * getDecryptedBuffer 同 key 复用（不中止、不重起，只等它转完）。
   * 开关 background_compat_transcode 默认开，关掉则只字不做。
   */
  prefetchNextEpisodes(vids, quality = 'auto', allowHevc = true) {
    if (!this.backgroundPrefetchEnabled) return;
    const list = (Array.isArray(vids) ? vids : [vids])
      .map(v => String(v || '').trim())
      .filter(v => /^\d{1,30}$/.test(v))
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .slice(0, 2);
    list.forEach((vid, i) => this.prefetchNextEpisode(vid, quality, allowHevc, list.slice(i + 1)));
  }

  prefetchNextEpisode(vid, quality = 'auto', allowHevc = true, nextVids = []) {
    if (!this.backgroundPrefetchEnabled) return;
    if (!vid || !/^\d{1,30}$/.test(String(vid))) return;
    const key = this.cacheKey(vid, quality, allowHevc);
    if (this.cache.has(key) || this.inFlight.has(key) || this.prefetchTimers.has(key) || this.hasDiskTranscode(key)) return;
    if (this.prefetchTimers.size >= 2) {
      const oldest = this.prefetchTimers.keys().next().value;
      clearTimeout(this.prefetchTimers.get(oldest));
      this.prefetchTimers.delete(oldest);
    }
    const timer = setTimeout(() => {
      this.prefetchTimers.delete(key);
      const controller = new AbortController();
      this.getStreamingPlan(String(vid), quality, controller.signal, 0, nextVids, false, allowHevc).then(plan => {
        if (plan) {
          logger.info('StreamService', `[Prefetch] 成功预热后续分集流分片计划: vid=${vid}`);
          return;
        }
        // 计划建不出来：该集要整集解密/转码，后台整集预处理，切集时命中缓存秒开。
        this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
          logger.info('StreamService', `[Prefetch] 成功后台预转码后续分集: vid=${vid}`);
        }).catch(err => {
          logger.warn('StreamService', `[Prefetch] 后台预转码分集 ${vid} 失败: ${err.message}`);
        });
      }).catch(err => {
        if (controller.signal.aborted) return;
        logger.warn('StreamService', `[Prefetch] 后续分集计划预热失败，改走后台整集预处理: vid=${vid}, 原因=${err.message}`);
        this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
          logger.info('StreamService', `[Prefetch] 成功后台预转码后续分集: vid=${vid}`);
        }).catch(error => {
          logger.warn('StreamService', `[Prefetch] 后台预转码分集 ${vid} 失败: ${error.message}`);
        });
      });
    }, 1500);
    timer.unref?.();
    this.prefetchTimers.set(key, timer);
  }

  /**
   * LRU 缓存修剪
   */
  pruneCache() {
    let bytes = [...this.cache.values()].reduce((sum, entry) => sum + entry.size, 0);
    while (this.cache.size > this.maxCacheCount || bytes > this.maxCacheBytes) {
      const oldestKey = this.cache.keys().next().value;
      bytes -= this.cache.get(oldestKey).size;
      this.cache.delete(oldestKey);
    }
  }

  /**
   * 处理 HTTP Range 播放请求 (边下边解边播的核心接口)
   */
  async getStreamingPlan(vid, quality, signal, minValidityMs = 0, nextVids = [], progressive = false, allowHevc = true) {
    const key = this.cacheKey(vid, quality, allowHevc);
    const cached = this.plans.get(key);
    if (cached && (cached.active || cached.expires > Date.now() + minValidityMs)) { this.plans.delete(key); this.plans.set(key, cached); return cached.plan; }
    const t0 = Date.now();
    logger.info('StreamService', `开始构建流式分片播放计划: vid=${vid}, quality=${quality}`);
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      if (attempt > 0) {
        // 瞬时失败（超时/跳转/网络异常）常因签名地址已失效：清掉缓存的播放信息，重新解析后再试一次
        appSource.clearEntryCache?.(vid);
        this.deleteDiskTranscode(this.cacheKey(vid, quality, true)).catch(() => {});
        this.deleteDiskTranscode(this.cacheKey(vid, quality, false)).catch(() => {});
        logger.warn('StreamService', `流式分片计划构建失败，刷新播放地址后重试: vid=${vid}, 原因=${lastError?.message || '未知'}`);
      }
      const info = await appSource.fetchAppPlayUrl(vid, {
        quality,
        allowLowerQuality: true,
        allowBytevc2: true,
        allowHevc,
        allowHevcTranscode: this.canTranscodeHevc(),
        signal,
        nextVids,
      });
      if (this.needsTranscode(info.codec, allowHevc)) {
        return progressive && Number.isFinite(info.duration) && info.duration > 0 && info.duration <= 86400
          ? { bytevc2: true, info }
          : null;
      }
      const rawVariants = info.variants?.length ? info.variants : [info];
      // 智能排序：在保持编码与画质层级的前提下，优先排除同层级受限速的节点 (如 v9-reading-video)
      const variants = this.sortVariantsByCdnPriority(rawVariants);
      // 全部候选一起竞速、最快者胜，保证起播速度；解码兼容性由客户端按集兜底
      // （某集解码失败才单独切兼容片源/渐进转码），不在这里为了优先 H.264 而串行等待。
      const outcome = await this.preparePlanFromCandidates(variants, info, signal);
      if (outcome.plan) {
        // Another request may have started serving a plan while this one was preparing.
        const active = this.plans.get(key);
        if (active?.active) return active.plan;
        logger.info('StreamService', `流式分片计划构建完成: vid=${vid}, 大小=${outcome.plan.size} 字节, 耗时=${Date.now() - t0}ms`);
        this.plans.set(key, { plan: outcome.plan, expires: Date.now() + 600000 });
        while (this.plans.size > 12 || [...this.plans.values()].reduce((sum, item) => sum + item.plan.bytes, 0) > this.maxPlanBytes) {
          this.plans.delete(this.plans.keys().next().value);
        }
        return outcome.plan;
      }
      if (outcome.rangeUnsupported) {
        logger.warn('StreamService', `所有候选CDN节点均不支持Range，回退至内存缓冲模式: vid=${vid}`);
        return null;
      }
      lastError = outcome.error || new Error('视频源不可用');
      if (signal?.aborted) throw lastError;
    }
    throw lastError || new Error('视频源不可用');
  }

  /**
   * 并发竞速候选 CDN 节点构建分片计划：任一节点先成功即返回并中止其余节点，
   * 避免某个慢/限速节点串行等待 15 秒超时后才轮到下一个候选
   */
  async preparePlanFromCandidates(variants, info, signal) {
    const candidates = (Array.isArray(variants) ? variants : []).slice(0, 3);
    if (!candidates.length) return { error: new Error('视频源不可用') };
    const controllers = candidates.map(() => new AbortController());
    const errors = new Array(candidates.length).fill(null);
    let rangeUnsupportedCount = 0;
    const attempts = candidates.map((variant, index) => {
      const candidateSignal = signal ? AbortSignal.any([signal, controllers[index].signal]) : controllers[index].signal;
      return rangeMedia.prepareRangeMedia({ ...variant, contentKey: variant.contentKey || info.contentKey }, this.requestOptions, candidateSignal)
        .then(plan => ({ plan, index }))
        .catch(error => {
          errors[index] = error;
          if (error?.code === 'RANGE_UNSUPPORTED') {
            rangeUnsupportedCount++;
            logger.warn('StreamService', 'CDN节点不支持Range，等待其他候选');
          } else {
            logger.warn('StreamService', `候选CDN节点异常，等待其他候选: ${error?.message || error}`);
          }
          return null;
        });
    });
    const plan = await new Promise(resolve => {
      let remaining = attempts.length;
      let settled = false;
      for (const attemptPromise of attempts) {
        attemptPromise.then(result => {
          if (result?.plan) {
            if (!settled) {
              settled = true;
              controllers.forEach((controller, i) => { if (i !== result.index) controller.abort(); });
              resolve(result.plan);
            }
          } else if (--remaining === 0 && !settled) {
            settled = true;
            resolve(null);
          }
        });
      }
    });
    if (plan) return { plan };
    return {
      rangeUnsupported: rangeUnsupportedCount === candidates.length,
      error: errors.filter(Boolean).at(-1) || null
    };
  }

  acquireStreamSlot(res) {
    if (res.destroyed) return false;
    if (this.activeStreams < 3 && !this.waitingStreams.length) {
      this.activeStreams++;
      return true;
    }
    if (this.waitingStreams.length >= 6) return false;
    return new Promise(resolve => {
      let settled = false;
      const waiter = { finish: admitted => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.removeListener?.('close', disconnected);
        const index = this.waitingStreams.indexOf(waiter);
        if (index >= 0) this.waitingStreams.splice(index, 1);
        if (admitted) this.activeStreams++;
        resolve(admitted);
      } };
      const disconnected = () => waiter.finish(false);
      const timer = setTimeout(() => waiter.finish(false), 1500);
      timer.unref?.();
      this.waitingStreams.push(waiter);
      res.once?.('close', disconnected);
    });
  }

  releaseStreamSlot() {
    this.activeStreams--;
    while (this.activeStreams < 3 && this.waitingStreams.length) {
      this.waitingStreams[0].finish(true);
    }
  }

  async handleStream(req, res, vid) {
    const admitted = await this.acquireStreamSlot(res);
    if (!admitted) {
      if (!res.destroyed) { res.writeHead(503); res.end(); }
      return;
    }
    if (res.destroyed) { this.releaseStreamSlot(); return; }
    // 不再中止下一集的分片计划预热：它只是轻量拉取元数据，中止反而让每次切集/拖动都重新冷启构建。
    const controller = new AbortController();
    this.streamControllers.add(controller);
    const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
    res.once?.('close', disconnected);
    const t0 = Date.now();
    const refreshToken = req.query?.refresh ? String(req.query.refresh).trim() : '';
    const isRefresh = Boolean(refreshToken && refreshToken !== '0' && refreshToken !== 'false');
    const quality = normalizeDownloadQuality(req.query?.quality || 'auto');
    const allowHevc = req.query?.hevc !== '0';
    const planKey = this.cacheKey(vid, quality, allowHevc);
    if (isRefresh) {
      const refreshKey = `${planKey}:${refreshToken}`;
      if (!this.consumedRefreshes.has(refreshKey)) {
        this.consumedRefreshes.set(refreshKey, Date.now());
        this.plans.delete(this.cacheKey(vid, quality, true));
        this.plans.delete(this.cacheKey(vid, quality, false));
        this.plans.delete(String(vid));
        this.cache.delete(this.cacheKey(vid, quality, true));
        this.cache.delete(this.cacheKey(vid, quality, false));
        this.fragmentCache.delete(this.cacheKey(vid, quality, true));
        this.fragmentCache.delete(this.cacheKey(vid, quality, false));
        this.cache.delete(String(vid));
        appSource.clearEntryCache?.(vid);
        logger.info('StreamService', `收到单次有效刷新指令，已清空播放计划与模型缓存: vid=${vid}, token=${refreshToken}`);
        while (this.consumedRefreshes.size > 200) {
          this.consumedRefreshes.delete(this.consumedRefreshes.keys().next().value);
        }
      }
    }
    const nextVids = [];
    if (req.query?.next_vids) {
      for (const v of req.query.next_vids.split(',')) {
        const clean = v.trim();
        if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
      }
    }
    if (req.query?.next_vid) {
      const clean = String(req.query.next_vid).trim();
      if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
    }
    try {
      logger.info('StreamService', `收到流媒体Range请求: vid=${vid}, Range=${req.headers.range || '全量'}, quality=${quality}`);
      if (this.cache.has(planKey) || (allowHevc && this.cache.has(String(vid))) || this.hasDiskTranscode(planKey)) {
        logger.info('StreamService', `命中完整视频内存缓存，直接进入缓冲分片播放: vid=${vid}, quality=${quality}`);
        return await this.handleBufferedStream(req, res, vid, allowHevc);
      }
      const cachedFragment = this.fragmentCache.get(planKey);
      if (cachedFragment && (req.query?.mse === '1' || req.query?.mse === 'stream')) {
        this.fragmentCache.delete(planKey);
        this.fragmentCache.set(planKey, cachedFragment);
        if (req.query.mse === 'stream') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': cachedFragment.buffer.length, 'Cache-Control': 'no-store' });
          res.end(cachedFragment.buffer);
        } else {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: cachedFragment.duration }));
        }
        return;
      }
      const progressive = req.query?.mse === '1' || req.query?.mse === 'stream';
      const plan = await this.getStreamingPlan(vid, quality, controller.signal, 0, nextVids, progressive, allowHevc);
      if (!plan) return await this.handleBufferedStream(req, res, vid, allowHevc);
      const planEntry = this.plans.get(planKey);
      if (planEntry?.plan === plan) planEntry.active = true;
      // 当前集计划就绪即触发后台预取后续 2 集（计划预热 + 需要时整集预转码），
      // 替代原来等整段流传完才做的单集元数据预热，预取有整个播放时长可用。
      // nextVids 已含 next_vid（去重后按 query 顺序），方法内取前 2 集。
      this.prefetchNextEpisodes(nextVids, quality, allowHevc);
      if (plan.bytevc2) {
        if (req.query?.mse !== 'stream') {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: plan.info.duration }));
          return;
        }
        if (req.method === 'HEAD') { res.writeHead(405); res.end(); return; }
        const existing = this.inFlight.get(planKey);
        if (existing?.background) existing.controller.abort(new Error('Progressive playback started'));
        // 前台渐进转码开始前，中止其他后台预取任务（与 getDecryptedBuffer 的
        // “前台 supersede 后台”同一规则）：不让后台转码占着 FFmpeg / 带宽，
        // 前台才能立刻起播；被中止的预取会在下次流开始时重新触发。
        for (const job of this.inFlight.values()) {
          if (job.background) job.controller.abort(new Error('Foreground playback started'));
        }
        const { buffer, variant } = await this.downloadFastestMedia(plan.info.variants, plan.info, 25000, controller.signal);
        const rawKey = variant.contentKey || plan.info.contentKey;
        const key = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey || '', 'hex');
        // 渐进转码同样走单槽优先级队列（前台优先级 2）：同一时间只跑一个
        // FFmpeg，避免与后台预取转码抢 CPU；排队等的是空闲槽位而非重起。
        const releaseCompat = await this.compatQueue.acquire({
          signal: controller.signal,
          getPriority: () => 2,
        }).catch(err => { if (controller.signal.aborted) throw controller.signal.reason; throw err; });
        try {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
        const service = this;
        async function* collectFragments() {
          const started = Date.now();
          let size = 0;
          let chunks = [];
          for await (const chunk of service.progressiveTranscode(buffer, key, controller.signal)) {
            if (!size) logger.info('StreamService', `[ByteVC2] 首批转换数据就绪: vid=${vid}, 耗时=${Date.now() - started}ms`);
            size += chunk.length;
            if (chunks && size <= 64 * 1024 * 1024) chunks.push(chunk);
            else chunks = null;
            yield chunk;
          }
          if (chunks && !controller.signal.aborted) {
            const fragmentBuffer = Buffer.concat(chunks, size);
            service.fragmentCache.set(planKey, { buffer: fragmentBuffer, duration: plan.info.duration });
            service.writeDiskTranscode(planKey, fragmentBuffer, { vid, quality, allowHevc }).catch(() => {});
            while (service.fragmentCache.size > 2 || [...service.fragmentCache.values()].reduce((n, item) => n + item.buffer.length, 0) > 64 * 1024 * 1024) {
              service.fragmentCache.delete(service.fragmentCache.keys().next().value);
            }
          }
          logger.info('StreamService', `[ByteVC2] 分片转换完成: vid=${vid}, 输出=${size} 字节, 耗时=${Date.now() - started}ms`);
        }
        await pipeline(Readable.from(collectFragments(), { objectMode: false }), res);
        } finally {
          releaseCompat();
        }
        return;
      }
      const total = plan.size;
      let start = 0, end = total - 1;
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
        if (!match[1]) {
          const suffix = Number(match[2]);
          start = Number.isSafeInteger(suffix) && suffix > 0 ? Math.max(0, total - suffix) : NaN;
        } else { start = Number(match[1]); end = match[2] ? Number(match[2]) : total - 1; }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return;
        }
        end = Math.min(end, total - 1);
      }
      if (res.destroyed) return;
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
        ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {})
      });
      if (req.method === 'HEAD') { res.end(); return; }
      await pipeline(Readable.from(plan.read(start, end, controller.signal), { objectMode: false, highWaterMark: 64 * 1024 }), res);
      logger.info('StreamService', `流式分片传输完成: vid=${vid}, 区间=${start}-${end}/${total}, 耗时=${Date.now() - t0}ms`);
    } catch (error) {
      const isClientAbort = controller.signal.aborted ||
        error.name === 'AbortError' ||
        error.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        error.code === 'ECONNRESET' ||
        error.message === 'Playback disconnected';

      if (!isClientAbort) {
        logger.error('StreamService', `流媒体播放异常 vid=${vid}: ${error.message}`);
        if (!res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(500, {
              'Content-Type': 'application/json',
              'X-Stream-Error-Code': error.code || 'STREAM_ERROR',
            });
            res.end(JSON.stringify({
              code: error.code || 'STREAM_ERROR',
              error: error.message || '视频源加载失败，请稍后重试',
            }));
          }
          else res.destroy(error);
        }
      } else {
        logger.info('StreamService', `客户端断开连接 (Seek/切集): vid=${vid}`);
      }
    } finally {
      res.removeListener?.('close', disconnected);
      this.streamControllers.delete(controller);
      this.releaseStreamSlot();
    }
  }

  async handleBufferedStream(req, res, vid, allowHevc = req.query?.hevc !== '0') {
    try {
      const controller = new AbortController();
      const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
      res.once?.('close', disconnected);
      let buffer;
      try {
        buffer = await this.getDecryptedBuffer(vid, req.query?.quality || 'auto', { signal: controller.signal, allowHevc });
      } finally {
        res.removeListener?.('close', disconnected);
      }
      if (res.destroyed) return;
      const nextVids = [];
      if (req.query?.next_vids) {
        for (const v of req.query.next_vids.split(',')) {
          const clean = v.trim();
          if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
        }
      }
      const followVids = nextVids.filter(v => v !== String(req.query?.next_vid) && v !== String(vid));
      if (req.method === 'GET' && !res.destroyed) {
        // 本集已就绪，立即后台预取后续 2 集（计划预热 + 需要时整集预转码）。
        this.prefetchNextEpisodes([req.query?.next_vid, ...followVids], req.query?.quality || 'auto', allowHevc);
      }
      const total = buffer.length;
      const range = req.headers.range;

      if (!range) {
        // 无 Range 头，直接返回完整流
        res.writeHead(200, {
          'Content-Length': total,
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store'
        });
        if (req.method === 'HEAD') return res.end();
        return res.end(buffer);
      }

      // 解析 Range 头，例如 "bytes=0-1048575"
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      let start = NaN, end = NaN;
      if (match && (match[1] || match[2])) {
        if (!match[1]) {
          const suffix = Number(match[2]);
          if (Number.isSafeInteger(suffix) && suffix > 0) {
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
        } else {
          start = Number(match[1]);
          end = match[2] ? Number(match[2]) : total - 1;
        }
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      const chunkSize = (end - start) + 1;

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, no-store'
      });

      if (req.method === 'HEAD') return res.end();
      res.end(buffer.subarray(start, end + 1));
    } catch (err) {
      console.error(`[StreamService] 播放流服务异常 vid: ${vid}`, err);
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(err.status || 500, {
          'Content-Type': 'application/json',
          'X-Stream-Error-Code': err.code || 'STREAM_ERROR',
        });
        res.end(JSON.stringify({
          code: err.code || 'STREAM_ERROR',
          error: err.message || '视频源加载失败，请稍后重试',
        }));
      }
    }
  }
}

module.exports = new StreamService();
