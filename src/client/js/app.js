// SPDX-License-Identifier: GPL-3.0-only
const { createApp, ref, computed, onMounted, onUnmounted, nextTick, watch } = Vue;

// 自动识别 macOS / Windows / Linux 宿主平台并注入 root class
const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.userAgentData && navigator.userAgentData.platform === 'macOS');
const isDesktop = /Electron\//.test(navigator.userAgent);
document.documentElement.classList.add(isDesktop ? (isMac ? 'platform-mac' : /Windows/i.test(navigator.userAgent) ? 'platform-win' : 'platform-linux') : 'platform-browser');

const app = createApp({
  setup() {
    // 视图模式与导航状态
    const viewMode = ref('catalog'); // 'catalog' | 'feed' | 'theater'
    const currentTab = ref('hot-drama'); // 'hot-drama' | 'real-drama' | 'comic-drama' | 'ai-drama' | 'history' | 'favorites' | 'search'

    // 顶栏入口自定义（移植自上游 jackotom/hongguo-drama 9.9.5「侧边栏功能模块」
    // 自定义开关，按本仓库顶栏导航适配）：逐项显示/隐藏、记住设置、恢复默认；
    // 至少保留一个可见入口，隐藏当前页/默认首页时自动落到第一个可见入口。
    const NAV_ENTRIES = [
      { key: 'feed-comic', label: '漫剧推荐' },
      { key: 'feed-real', label: '真人剧推荐' },
      { key: 'hot-drama', label: '热门榜单' },
      { key: 'real-drama', label: '真人短剧' },
      { key: 'comic-drama', label: '精品漫剧' },
      { key: 'ai-drama', label: 'AI 短剧' },
      { key: 'history', label: '观影历史' },
      { key: 'favorites', label: '我的收藏' }
    ];
    const navHiddenEntries = ref([]);
    const showNavSettingsModal = ref(false);
    // 归一化隐藏列表：只认已知入口、去重；全隐藏时强制保留第一个入口，
    // 保证顶栏永远有可达页面（防锁死，与上游「软件设置始终保留」同理）。
    function normalizeNavHidden(value) {
      const known = new Set(NAV_ENTRIES.map(entry => entry.key));
      const hidden = [...new Set(Array.isArray(value) ? value.filter(key => known.has(key)) : [])];
      if (hidden.length >= NAV_ENTRIES.length) {
        return hidden.filter(key => key !== NAV_ENTRIES[0].key);
      }
      return hidden;
    }
    function isNavEntryVisible(key) {
      return !navHiddenEntries.value.includes(key);
    }
    const visibleNavEntries = computed(() => NAV_ENTRIES.filter(entry => isNavEntryVisible(entry.key)));
    // 当前所在入口的 key；剧场/搜索等非导航页返回 ''，不参与隐藏兜底。
    function currentNavEntryKey() {
      if (viewMode.value === 'feed') return feedKind.value === 'real' ? 'feed-real' : 'feed-comic';
      if (viewMode.value === 'catalog') return currentTab.value;
      return '';
    }
    function goToNavEntry(key) {
      if (key === 'feed-comic') return enterFeed('comic');
      if (key === 'feed-real') return enterFeed('real');
      return switchTab(key);
    }
    // 落到第一个可见入口（默认首页被隐藏、或当前页刚被隐藏时用）。
    function goToFirstVisibleNavEntry() {
      const first = visibleNavEntries.value[0];
      if (first) return goToNavEntry(first.key);
    }
    function toggleNavEntry(key) {
      if (!NAV_ENTRIES.some(entry => entry.key === key)) return;
      const hiding = isNavEntryVisible(key);
      if (hiding && visibleNavEntries.value.length <= 1) {
        notify('至少保留一个导航入口');
        return;
      }
      navHiddenEntries.value = normalizeNavHidden(
        hiding ? [...navHiddenEntries.value, key] : navHiddenEntries.value.filter(item => item !== key)
      );
      savePreferences({ navHiddenEntries: [...navHiddenEntries.value] });
      // 隐藏的正是当前页时，立即跳到第一个可见入口，避免停在无入口的页面。
      if (hiding && currentNavEntryKey() === key) goToFirstVisibleNavEntry();
    }
    function resetNavEntries() {
      navHiddenEntries.value = [];
      savePreferences({ navHiddenEntries: [] });
      notify('导航入口已恢复默认');
    }
    function openNavSettingsModal() {
      showAppMenu.value = false;
      showNavSettingsModal.value = true;
    }
    function closeNavSettingsModal() {
      showNavSettingsModal.value = false;
    }
    const searchKeyword = ref('');
    const searchHistory = ref([]);
    const showSearchHistory = ref(false);
    let searchHistoryRevision = 0;
    let searchHistoryQueue = Promise.resolve();
    const hotTags = ref(['离婚', '战神', '重生', '逆袭', '神医', '千金', '豪门', '甜宠', '年代', '废土', '星际', '极寒', '乱世', '洪荒']);

    // 目录与短剧列表
    const currentDramas = ref([]);
    const currentPage = ref(1);
    const rankMode = ref(false); // 分类页「排行榜」开关：真人/漫剧/AI 分类可切换到对应榜单
    function setRankMode(on) {
      rankMode.value = !!on;
      currentPage.value = 1;
      loadCatalog();
    }
    const loadingCatalog = ref(false);
    const catalogError = ref(null);
    const hasMore = ref(false);
    let catalogRequest = 0;
    let submittedKeyword = '';

    // 剧星榜（演员排行榜）状态
    const actors = ref([]);
    const actorPage = ref(1);
    const actorGender = ref('all'); // 'all' | 'male' | 'female'
    const actorHasMore = ref(false);
    const actorRankDate = ref('');
    const loadingActors = ref(false);
    const activeActor = ref(null);
    const activeActorDetail = ref(null);
    const actorWorks = ref([]);
    const actorWorksOffset = ref(0);
    const actorWorksTotal = ref(0);
    const actorWorksHasMore = ref(false);
    const loadingActorWorks = ref(false);
    const loadingMoreWorks = ref(false);
    const actorWorksError = ref('');
    let currentActorRequestId = 0;
    let actorRankingRequestId = 0;

    // 剧场模式与播放器
    const videoEl = ref(null);
    const enhanceCanvas = ref(null);
    const activeSeries = ref(null);
    const activeEpisodes = ref([]);
    const activeEpisodeIndex = ref(1);
    const isFavorited = ref(false);
    const isPlaying = ref(false);
    const isBuffering = ref(false);
    const videoErrorMessage = ref('');
    const currentTime = ref(0);
    const duration = ref(0);
    const bufferedPercent = ref(0);
    const playbackRate = ref('1.0');
    const showSpeedMenu = ref(false);
    function selectSpeed(rate) {
      playbackRate.value = rate;
      savePreferences({ playbackRate: rate });
      showSpeedMenu.value = false;
      changeSpeed();
    }
    const volume = ref(1.0);
    const isMuted = ref(false);
    const videoResolution = ref({ width: 0, height: 0 });

    const resolutionText = computed(() => {
      const w = videoResolution.value.width;
      const h = videoResolution.value.height;
      if (!w || !h) return '';
      const minDim = Math.min(w, h);
      if (minDim >= 2160) return '4K';
      if (minDim >= 1440) return '2K';
      if (minDim >= 1080) return '1080p';
      if (minDim >= 720) return '720p';
      if (minDim >= 540) return '540p';
      if (minDim >= 480) return '480p';
      if (minDim >= 360) return '360p';
      return `${minDim}p`;
    });

    const resolutionTitle = computed(() => {
      const w = videoResolution.value.width;
      const h = videoResolution.value.height;
      if (!w || !h) return '分辨率加载中';
      return `当前视频分辨率：${w} × ${h} (${resolutionText.value})`;
    });
    const watchedMap = ref(new Map()); // seriesId -> Set(epIndexes)
    let progressTimer = null;
    let pendingResumeSec = 0;
    let progressReady = false;
    let lastNearEndPrefetch = 0;
    let theaterRequest = 0;
    let catalogScrollTop = 0;
    let fullscreenExitAt = 0;
    const toastText = ref('');
    const osdMessage = ref('');
    let toastTimer, osdTimer;
    const sidebarOpen = ref(true);
    // 关灯模式（移植自上游 9.0）：压暗播放器周边界面、聚焦画面；状态记住，
    // Esc 或点击暗幕退出。仅剧场视图生效，离开剧场不强制清掉偏好。
    const lightsOff = ref(false);
    function applyLightsOffClass() {
      // 剧场视图层级低于顶栏，暗幕盖不住顶栏；靠 body class 把顶栏一并压暗
      document.body?.classList?.toggle('lights-off', lightsOff.value && viewMode.value === 'theater');
    }
    function toggleLightsOff(next) {
      lightsOff.value = typeof next === 'boolean' ? next : !lightsOff.value;
      savePreferences({ lightsOff: lightsOff.value });
      applyLightsOffClass();
      showOSD(lightsOff.value ? '已关灯，Esc 或点击暗处开灯' : '已开灯');
    }
    const isScrubbing = ref(false);
    const isFullscreen = ref(false);
    const isControlsHidden = ref(false);
    let controlsHideTimer = null;
    const previewTime = ref(0);
    const previewPercent = ref(0);
    const showPreview = ref(false);
    const showDramaDetailModal = ref(false);
    const relatedSeasons = ref([]);
    const isCheckingSeasons = ref(false);
    const seriesBaseTitle = ref('');
    const showSeasonsModal = ref(false);
    const sidebarTab = ref('episodes'); // 'episodes' | 'seasons'
    const titleCopied = ref(false);
    let titleCopiedTimer = null;
    const seasonsCache = new Map();
    let currentSeasonsRequest = 0;
    const showAppMenu = ref(false);
    const currentDeviceId = ref('');
    const isResettingDevice = ref(false);
    const danmakuEnabled = ref(true);
    const showDanmakuSettings = ref(false);
    const danmakuLayer = ref(null);
    let danmakuEngine = null;
    let danmakuResizeObserver = null;
    function stopDanmakuAnimation() {
      danmakuResizeObserver?.disconnect();
      danmakuResizeObserver = null;
      danmakuEngine?.destroy();
      danmakuEngine = null;
    }

    // 弹幕官方表情（移植自上游 jackotom/hongguo-drama 9.8，PR #250，GPL-3.0）：
    // 官方客户端把表情发成 [微笑] 这类方括号代码；有官网编号的优先加载红果
    // CDN PNG，加载前/失败时回退系统 Emoji，占位宽度固定避免弹幕抖动。
    const DANMAKU_EMOJI = Object.freeze({
      大笑: '😄', 捂脸: '🤦', 爱慕: '😍', 赞: '👍', 点赞: '👍', 笑哭: '😂', 笑: '😄',
      狗头: '🐶', doge: '🐶', 666: '🙌', 灵光一闪: '💡', 灵机一动: '💡', 滑稽: '🤪',
      看: '👀', 盯: '👀', what: '😲', 星星眼: '🤩', 打脸: '🤕', 思考: '🤔',
      疑问: '❓', 什么: '❓', 憨笑: '😁', 呲牙: '😁', 奸笑: '😏', 坏笑: '😏',
      酷拽: '😎', 酷: '😎', 得意: '😌', 偷笑: '🤭', 捂嘴笑: '🤭', 小鼓掌: '👏',
      鼓掌: '👏', 比心: '🫰', 爱心: '❤️', 心: '❤️', 送心: '💗', 生气: '😠',
      怒: '😠', 发怒: '😡', 咒骂: '🤬', 流泪: '😢', 哭: '😭', 泣不成声: '😭',
      泪奔: '😭', 大哭: '😭', 快哭了: '🥹', 晕: '😵', 困: '😪', 睡: '😴',
      衰: '😩', 绝望: '😩', 擦汗: '😓', 汗: '😓', 抠鼻: '😤', 抓狂: '😫',
      震惊: '😱', 惊讶: '😮', ok: '👌', 耶: '✌️', 胜利: '✌️', 微笑: '🙂',
      害羞: '😊', 抱抱: '🤗', 拥抱: '🤗', 抱拳: '🙏', 拜托: '🙏', 握手: '🤝',
      白眼: '🙄', 翻白眼: '🙄', 鲜花: '🌹', 玫瑰: '🌹', 花: '🌸', 送花: '🌹',
      加油: '💪', 强: '💪', 厉害: '👍', 无语: '😑', 叹气: '😮‍💨', 吃瓜: '🍉',
      柠檬: '🍋', 尴尬: '😅', 暗中观察: '🕵️', 心碎: '💔', 伤心: '💔', 礼物: '🎁', 饱了: '😋',
      可爱: '🥰', 可怜: '🥺', 委屈: '🥺', 没看够: '🥺', 爽: '😆', 开心: '😄',
      亲亲: '😘', 飞吻: '😘', 色: '😍', 舔屏: '🤤', 吐血: '🤮', 再见: '👋',
      拜拜: '👋', 鄙视: '😒', 难过: '😞', 撇嘴: '😕', 调皮: '😜', 做鬼脸: '😜',
      吐舌: '😛', 皱眉: '😣', 恐惧: '😨', 惊呆: '😮', 探究: '🧐', 机智: '🤓',
      顶帖: '🔝', 破涕为笑: '😂',
      尬笑: '😅', 吐: '🤮', 敬礼: '🫡', 石化: '🗿', kiss: '💋', 懂了: '💡', 重拳出击: '👊',
      你细品: '🧐', 赶稿中: '✍️', 注意: '⚠️', 码住: '📌', 学会了: '📚', 求爆更: '📣', 求关注: '🙏', 马上有福: '🐎'
    });
    // 红果官网 8662 表情编号。「马上有福」没有对应的网页图片，仅走 Unicode 回退。
    const HONGGUO_EMOJI = Object.freeze({
      微笑: 1, 偷笑: 2, 笑: 3, 什么: 4, 害羞: 5, 爱慕: 6, 飞吻: 7, 奸笑: 8, 尬笑: 9, 思考: 10,
      撇嘴: 11, 做鬼脸: 12, 酷: 13, 翻白眼: 14, 惊呆: 15, 震惊: 16, 送心: 17, 委屈: 18, 快哭了: 19, 笑哭: 20,
      哭: 21, 大笑: 22, 舔屏: 23, 怒: 24, 捂脸: 25, 吐: 26, 恐惧: 27, 抓狂: 28, 敬礼: 29, 石化: 30,
      ok: 31, 赞: 32, 爱心: 33, 伤心: 34, kiss: 35, 懂了: 36, 探究: 37, 重拳出击: 38, 吃瓜: 39, 盯: 40,
      你细品: 41, 赶稿中: 42, 注意: 43, 饱了: 44, 码住: 45, 学会了: 46, 顶帖: 47, 求爆更: 48, 求关注: 49, 爽: 50,
      鼓掌: 51, 没看够: 52, 送花: 53
    });
    const DANMAKU_EMOJI_CDN = 'https://lf3-static.bytednsdoc.com/obj/eden-cn/ukj-slcvu-oadvyn/ljhwZthlaukjlkulzlp/share/emoji/8662';
    // 把弹幕文本拆成普通文本段与表情段；未知代码原样保留，不吞字。
    function parseDanmakuText(value) {
      const text = String(value ?? '');
      const parts = [];
      let lastIndex = 0;
      for (const match of text.matchAll(/\[([^\[\]\r\n]{1,16})\]/g)) {
        const name = match[1].toLowerCase();
        if (!Object.hasOwn(DANMAKU_EMOJI, name)) continue;
        if (match.index > lastIndex) parts.push({ type: 'text', text: text.slice(lastIndex, match.index) });
        parts.push({ type: 'emoji', code: name, emoji: DANMAKU_EMOJI[name], id: HONGGUO_EMOJI[name] || 0 });
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < text.length) parts.push({ type: 'text', text: text.slice(lastIndex) });
      return parts;
    }
    function danmakuDisplayText(value) {
      return parseDanmakuText(value).map(part => part.type === 'emoji' ? part.emoji : part.text).join('');
    }
    // 渲染一条弹幕的文本节点：官方表情先占位显示系统 Emoji，PNG 加载成功后
    // 原地替换（占位宽度固定，不抖动）；加载失败则保留系统 Emoji。
    function appendDanmakuText(parent, value) {
      for (const part of parseDanmakuText(value)) {
        if (part.type === 'text' || !part.id) {
          parent.appendChild(document.createTextNode(part.type === 'emoji' ? part.emoji : part.text));
          continue;
        }
        const holder = document.createElement('span');
        holder.className = 'danmaku-emoji';
        const fallback = document.createTextNode(part.emoji);
        holder.appendChild(fallback);
        const img = document.createElement('img');
        img.alt = part.emoji;
        img.crossOrigin = 'anonymous';
        img.referrerPolicy = 'no-referrer';
        img.hidden = true;
        img.onload = () => { fallback.remove(); img.hidden = false; };
        img.onerror = () => { img.remove(); };
        img.src = `${DANMAKU_EMOJI_CDN}/emoji_dr_${part.id}.png`;
        holder.appendChild(img);
        parent.appendChild(holder);
      }
    }

    // 根据文本长度和点赞标识预估弹幕的物理渲染像素宽度
    function estimateDanmakuWidth(text, likes = 0) {
      let width = 12; // 基础边距
      // 表情代码按替换后的显示文本估宽，避免 [微笑] 被当成 4 个字高估轨道间距
      const str = danmakuDisplayText(text);
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        // ASCII 半角字符约 10px，全角/中文约 20px (对应 font-size: 20px)
        width += (code >= 0x20 && code <= 0x7e) ? 10 : 20;
      }
      if (likes > 0) {
        const likeStr = '+' + likes;
        width += 6 + likeStr.length * 8;
      }
      return width;
    }

    // 计算两相邻弹幕在同一轨道上不发生碰撞（间距 >= 8px）所需的最小时间差（秒）
    function calculateRequiredGap(wPrev, wNext, screenWidth, duration) {
      const gapPrev = duration * (wPrev + 8) / (screenWidth + wPrev);
      const gapNext = duration * (wNext + 8) / (screenWidth + wNext);
      return Math.max(gapPrev, gapNext);
    }

    // 基于真实物理时空长度与多轨道连续调度的弹幕“高赞优先”优选算法
    function prioritizeDanmakuItems(items, options = {}) {
      if (!Array.isArray(items) || !items.length) return [];
      const likesPriority = options.likesPriority !== false;
      if (!likesPriority) return [...items];

      const rows = Math.max(1, Number(options.rows) || 3);
      const screenWidth = Math.max(320, Number(options.screenWidth) || 800);
      const speedOption = options.speed || 'medium';
      const speedFactor = { fast: 12, medium: 16, slow: 20 }[speedOption] || 16;
      const duration = speedFactor;

      // 提取并预估每条弹幕的物理属性
      const candidates = items.map((item, index) => {
        const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
        const time = Number(item.time) || 0;
        const width = estimateDanmakuWidth(item.text, likes);
        return {
          raw: item,
          time,
          likes,
          width,
          index
        };
      });

      // 严格按时间先后排序；同时间点按点赞数降序优先
      candidates.sort((a, b) => {
        if (a.time !== b.time) return a.time - b.time;
        if (b.likes !== a.likes) return b.likes - a.likes;
        return a.index - b.index;
      });

      // 初始化每一条轨道的排期列表
      const tracks = Array.from({ length: rows }, () => ({ items: [] }));

      for (const c of candidates) {
        let freeTrackIndex = -1;
        let minGapToLast = Infinity;

        // 1. 查找是否存在无需发生阻挡冲突即可容纳 c 的空闲轨道
        for (let k = 0; k < rows; k++) {
          const trackItems = tracks[k].items;
          if (trackItems.length === 0) {
            freeTrackIndex = k;
            break;
          }
          const prev = trackItems[trackItems.length - 1];
          const reqGap = calculateRequiredGap(prev.width, c.width, screenWidth, duration);
          if (c.time >= prev.time + reqGap) {
            const gap = c.time - (prev.time + reqGap);
            if (gap < minGapToLast) {
              minGapToLast = gap;
              freeTrackIndex = k;
            }
          }
        }

        if (freeTrackIndex !== -1) {
          tracks[freeTrackIndex].items.push(c);
          continue;
        }

        // 2. 所有轨道均处于阻挡期（发生同屏碰撞冲突！）
        // 若当前弹幕拥有更高的点赞数，则淘汰正在阻挡它的低赞/0赞弹幕
        if (c.likes > 0) {
          let bestReplaceTrack = -1;
          let minIncumbentLikes = c.likes; // 必须严格低于 c 的点赞数
          let maxRemainingBlock = -Infinity;

          for (let k = 0; k < rows; k++) {
            const trackItems = tracks[k].items;
            const incumbent = trackItems[trackItems.length - 1];
            if (incumbent.likes >= c.likes) continue; // 现有弹幕点赞数不低于 c，不能替代

            // 检查剔除现有弹幕后，c 与该轨道倒数第二条弹幕是否无冲突
            let canReplace = true;
            if (trackItems.length >= 2) {
              const prevBefore = trackItems[trackItems.length - 2];
              const reqGapWithPrev = calculateRequiredGap(prevBefore.width, c.width, screenWidth, duration);
              if (c.time < prevBefore.time + reqGapWithPrev) {
                canReplace = false;
              }
            }

            if (canReplace) {
              const reqGap = calculateRequiredGap(incumbent.width, c.width, screenWidth, duration);
              const remainingBlock = (incumbent.time + reqGap) - c.time;

              // 优选原则：优先淘汰点赞最低的；若同为 0 赞，淘汰阻挡时间最长的
              if (incumbent.likes < minIncumbentLikes ||
                  (incumbent.likes === minIncumbentLikes && remainingBlock > maxRemainingBlock)) {
                minIncumbentLikes = incumbent.likes;
                maxRemainingBlock = remainingBlock;
                bestReplaceTrack = k;
              }
            }
          }

          if (bestReplaceTrack !== -1) {
            // 舍弃并替换该轨道上的低赞/0赞弹幕，让高赞弹幕上屏
            tracks[bestReplaceTrack].items.pop();
            tracks[bestReplaceTrack].items.push(c);
          }
        }
      }

      // 收集所有成功上轨的弹幕并恢复严格的时间戳顺序
      const result = [];
      for (let k = 0; k < rows; k++) {
        for (const entry of tracks[k].items) {
          result.push(entry.raw);
        }
      }

      result.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
      return result;
    }

    function startDanmakuAnimation() {
      if (!danmakuEnabled.value || !videoEl.value || !danmakuLayer.value || typeof Danmaku === 'undefined') return;
      if (danmakuEngine) {
        if (videoEl.value && !videoEl.value.paused) {
          danmakuEngine.play?.();
        }
        return;
      }
      const layer = danmakuLayer.value;
      const prioritized = prioritizeDanmakuItems(danmakuItems.value, {
        rows: danmakuRows.value,
        speed: danmakuSpeed.value,
        screenWidth: layer.offsetWidth || 800,
        likesPriority: danmakuLikesPriority.value
      });
      const comments = prioritized.map(item => ({
        time: item.time,
        likes: Number(item.likes) || 0,
        render() {
          const text = document.createElement('span');
          text.className = 'danmaku-item';
          text.style.color = danmakuColor(item);
          appendDanmakuText(text, item.text);
          if (item.likes > 0) {
            const likes = document.createElement('sup');
            likes.className = 'danmaku-likes';
            likes.textContent = '+' + item.likes;
            text.appendChild(likes);
          }
          return text;
        }
      }));
      danmakuEngine = new Danmaku({ container: layer, media: videoEl.value, comments, speed: danmakuSpeedForWidth(layer.offsetWidth) });
      if (videoEl.value && !videoEl.value.paused) {
        danmakuEngine.seek?.();
        danmakuEngine.play?.();
      }
      const resize = () => {
        if (!danmakuEngine || !layer.offsetWidth || !layer.offsetHeight) return;
        danmakuEngine.speed = danmakuSpeedForWidth(layer.offsetWidth);
        danmakuEngine.resize();
      };
      if (typeof ResizeObserver !== 'undefined') {
        danmakuResizeObserver = new ResizeObserver(resize);
        danmakuResizeObserver.observe(layer);
      }
    }
    function refreshDanmakuEngine() {
      stopDanmakuAnimation();
      nextTick(startDanmakuAnimation);
    }
    const changedPreferences = new Set();
    let preferencesQueue = Promise.resolve();
    function savePreferences(values) {
      Object.keys(values).forEach(key => changedPreferences.add(key));
      preferencesQueue = preferencesQueue.then(async () => {
        const response = await fetch('/api/preferences', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
        if (!response.ok) throw new Error('保存失败');
      }).catch(() => notify('播放器设置保存失败'));
    }
    async function loadPreferences() {
      try {
        const response = await fetch('/api/preferences');
        if (!response.ok) throw new Error('读取失败');
        const prefs = await response.json();
        const refs = { danmakuEnabled, danmakuRows, danmakuOpacity, danmakuSpeed, danmakuLikesPriority, volume, isMuted, playbackRate, fitMode, enhanceEnabled, lightsOff, theaterLayout, raceSourceEnabled };
        for (const [key, value] of Object.entries(prefs)) {
          if (refs[key] && !changedPreferences.has(key)) refs[key].value = value;
        }
        if (!changedPreferences.has('navHiddenEntries')) {
          navHiddenEntries.value = normalizeNavHidden(prefs.navHiddenEntries);
          // 默认首页/当前页被隐藏时落到第一个可见入口，避免开局无入口可达；
          // 剧场中不打断播放，推荐流启动定时器也会走第一个可见入口。
          const current = currentNavEntryKey();
          if (current && !isNavEntryVisible(current)) goToFirstVisibleNavEntry();
        }
        if (!danmakuEnabled.value) stopDanmakuAnimation();
        if (videoEl.value) {
          videoEl.value.volume = Number(volume.value);
          videoEl.value.muted = isMuted.value;
          videoEl.value.playbackRate = Number(playbackRate.value);
        }
      } catch (_) { /* Keep defaults when stored preferences cannot be read. */ }
    }
    const danmakuSpeed = ref('medium');
    function danmakuSpeedForWidth(width) {
      return Math.max(1, width / ({ fast: 12, medium: 16, slow: 20 }[danmakuSpeed.value] || 16));
    }
    watch(danmakuSpeed, () => {
      if (danmakuEngine && danmakuLayer.value?.offsetWidth) danmakuEngine.speed = danmakuSpeedForWidth(danmakuLayer.value.offsetWidth);
    });
    const danmakuRows = ref(3);
    const danmakuLikesPriority = ref(true);
    function toggleLikesPriority() {
      danmakuLikesPriority.value = !danmakuLikesPriority.value;
      savePreferences({ danmakuLikesPriority: danmakuLikesPriority.value });
      refreshDanmakuEngine();
    }
    const danmakuOpacity = ref(0.8);
    const danmakuItems = ref([]);
    const danmakuStatus = ref('');
    let danmakuKey = '';
    let danmakuRequest = 0;
    async function loadDanmaku(force = false) {
      const vid = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value)?.vid;
      const seriesId = activeSeries.value?.series_id;
      const key = `${seriesId}:${vid}`;
      if (!danmakuEnabled.value || !vid || !seriesId || (!force && key === danmakuKey)) return;
      danmakuKey = key;
      const request = ++danmakuRequest;
      danmakuItems.value = [];
      refreshDanmakuEngine();
      danmakuStatus.value = '弹幕加载中';
      try {
        const response = await fetch(`/api/danmaku/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}${force ? '?fresh=1' : ''}`);
        if (!response.ok) throw new Error('请求失败');
        const data = await response.json();
        if (request !== danmakuRequest) return;
        danmakuItems.value = Array.isArray(data.items) ? data.items : [];
        refreshDanmakuEngine();
        danmakuStatus.value = data.notice || (data.success ? `弹幕 ${danmakuItems.value.length} 条` : '弹幕加载失败');
      } catch (_) {
        if (request === danmakuRequest) danmakuStatus.value = '弹幕加载失败';
      }
    }
    function toggleDanmaku() {
      danmakuEnabled.value = !danmakuEnabled.value;
      savePreferences({ danmakuEnabled: danmakuEnabled.value });
      if (danmakuEnabled.value) { loadDanmaku(true); nextTick(startDanmakuAnimation); }
      else { stopDanmakuAnimation(); danmakuRequest++; danmakuKey = ''; danmakuItems.value = []; }
    }
    // 全剧统一点赞数档位，500 赞及以上使用最高热度颜色。
    function danmakuColor(item) {
      const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
      if (likes >= 500) return '#ff7777';
      if (likes >= 100) return '#ffad72';
      if (likes >= 20) return '#ffd87a';
      if (likes >= 1) return '#a8dcff';
      return '#ffffff';
    }
    watch([danmakuLayer, videoEl, danmakuRows, danmakuSpeed, danmakuLikesPriority], refreshDanmakuEngine, { flush: 'post' });
    const showAboutModal = ref(false);
    const appVersion = ref('');
    const showShortcutsModal = ref(false);

    function toggleAppMenu() {
      showAppMenu.value = !showAppMenu.value;
      if (showAppMenu.value) refreshWindowControl();
    }

    // 窗口置顶 / 小窗模式（上游 9.x）：经本地服务端转发给 Electron 主进程，
    // 浏览器模式下 available=false，菜单项禁用并注明桌面版可用。
    const windowControl = ref({ available: false, alwaysOnTop: false, smallWindow: false });
    async function refreshWindowControl() {
      try {
        const res = await fetch('/api/system/window', { cache: 'no-store' });
        if (res.ok) windowControl.value = await res.json();
      } catch (_) { /* 服务未就绪时保持不可用 */ }
    }
    async function applyWindowAction(action) {
      try {
        const res = await fetch('/api/system/window', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action })
        });
        if (res.ok) windowControl.value = await res.json();
      } catch (_) { notify('窗口操作失败'); }
    }
    // 剧场横/竖布局（上游横屏版/竖屏版思路）：横=播放器与选集左右排，
    // 竖=上下排；偏好记住。窄窗/小窗下竖排更贴合。
    const theaterLayout = ref('horizontal');
    // 多节点竞速取源（实验，默认关）：同设备对冲两个官方节点，失败回退顺序取源
    const raceSourceEnabled = ref(false);
    function toggleRaceSource() {
      raceSourceEnabled.value = !raceSourceEnabled.value;
      savePreferences({ raceSourceEnabled: raceSourceEnabled.value });
      notify(raceSourceEnabled.value ? '已开启多节点竞速取源（实验）' : '已关闭多节点竞速取源');
    }
    function toggleTheaterLayout() {
      theaterLayout.value = theaterLayout.value === 'vertical' ? 'horizontal' : 'vertical';
      savePreferences({ theaterLayout: theaterLayout.value });
      showOSD(theaterLayout.value === 'vertical' ? '竖排布局' : '横排布局');
    }

    function closeAppMenu() {
      showAppMenu.value = false;
    }

    async function fetchDeviceInfo() {
      try {
        const response = await fetch('/api/device');
        const data = await response.json();
        if (data?.device_id) {
          currentDeviceId.value = data.device_id;
        }
      } catch (_) {}
    }

    async function resetDevice() {
      showAppMenu.value = false;
      if (isResettingDevice.value) return;
      isResettingDevice.value = true;
      notify('正在向官方注册并生成新设备...');
      try {
        const response = await fetch('/api/device/reset', { method: 'POST' });
        const data = await response.json();
        if (data?.success && data?.device?.device_id) {
          currentDeviceId.value = data.device.device_id;
          notify(`已生成新设备 ID: ${data.device.device_id}`);
          if (viewMode.value === 'theater' && typeof loadDanmaku === 'function') {
            loadDanmaku(true);
          }
        } else {
          notify(data?.error || '生成新设备失败，请稍后重试');
        }
      } catch (err) {
        notify('生成新设备网络异常: ' + (err.message || '请重试'));
      } finally {
        isResettingDevice.value = false;
      }
    }

    function openAboutModal() {
      showAppMenu.value = false;
      showAboutModal.value = true;
      fetch('/api/system/version').then(res => {
        if (!res.ok) throw new Error('version unavailable');
        return res.json();
      }).then(data => { appVersion.value = typeof data.version === 'string' ? data.version : ''; }).catch(() => { appVersion.value = ''; });
      fetchDeviceInfo();
    }

    function closeAboutModal() {
      showAboutModal.value = false;
    }

    // 播放诊断（上游 9.9 一键诊断）：服务端汇总并脱敏，前端只展示/复制/导出
    const showDiagnosticsModal = ref(false);
    const diagnosticsText = ref('');
    const diagnosticsLoading = ref(false);
    async function openDiagnosticsModal() {
      showAppMenu.value = false;
      showDiagnosticsModal.value = true;
      diagnosticsLoading.value = true;
      diagnosticsText.value = '';
      try {
        const res = await fetch('/api/system/diagnostics', { cache: 'no-store' });
        if (!res.ok) throw new Error('diagnostics unavailable');
        const data = await res.json();
        diagnosticsText.value = typeof data.text === 'string' ? data.text : '';
      } catch (_) {
        diagnosticsText.value = '诊断信息获取失败，请确认本地服务正常后重试。';
      } finally {
        diagnosticsLoading.value = false;
      }
    }
    function closeDiagnosticsModal() {
      showDiagnosticsModal.value = false;
    }
    async function copyDiagnostics() {
      if (!diagnosticsText.value) return;
      await copyToClipboard(diagnosticsText.value, '诊断信息已复制');
    }
    function exportDiagnostics() {
      if (!diagnosticsText.value) return;
      const blob = new Blob([diagnosticsText.value], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'hongguo-diagnostics.txt';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function openShortcutsModal() {
      showAppMenu.value = false;
      showShortcutsModal.value = true;
    }

    function closeShortcutsModal() {
      showShortcutsModal.value = false;
    }

    async function openLogDir() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-dir', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开系统日志目录');
        } else {
          notify(res?.error || '未能打开日志目录');
        }
      } catch (e) {
        notify('打开日志目录失败');
      }
    }

    async function openLogFile() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-file', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开当前运行日志');
        } else {
          notify(res?.error || '未能打开运行日志');
        }
      } catch (e) {
        notify('打开运行日志失败');
      }
    }

    function openGithubRepo() {
      showAppMenu.value = false;
      window.open('https://github.com/Ruizoy/hongguo-open-player', '_blank');
    }

    function setControlsHidden(hidden) {
      isControlsHidden.value = hidden;
      if (typeof document !== 'undefined' && document.body?.classList) {
        document.body.classList.toggle('hide-cursor', Boolean(hidden && isFullscreen.value));
      }
    }

    function handleWindowMouseMove() {
      if (isFullscreen.value && isControlsHidden.value) {
        resetControlsTimer();
      }
    }

    function clearControlsTimer() {
      clearTimeout(controlsHideTimer);
    }

    function resetControlsTimer() {
      if (isControlsHidden.value) {
        setControlsHidden(false);
      }
      clearTimeout(controlsHideTimer);
      if (isFullscreen.value && isPlaying.value && !isScrubbing.value) {
        controlsHideTimer = setTimeout(() => {
          if (isFullscreen.value && isPlaying.value && !isScrubbing.value) {
            setControlsHidden(true);
          }
        }, 2500);
      }
    }
    function previewSeek(event) {
      const rect = event.currentTarget.getBoundingClientRect();
      const fraction = rect.width ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
      previewPercent.value = fraction * 100;
      previewTime.value = fraction * duration.value;
      showPreview.value = true;
    }
    function seekFromSlider(event) {
      if (!videoEl.value || !Number.isFinite(duration.value) || duration.value <= 0) return;
      const target = Math.max(0, Math.min(duration.value, Number(event.target.value)));
      videoEl.value.currentTime = target;
      currentTime.value = target;
      danmakuEngine?.seek?.();
    }
    function startScrubbing(event) {
      isScrubbing.value = true;
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      event.target.setPointerCapture?.(event.pointerId);
    }
    function finishScrubbing(event) {
      isScrubbing.value = false;
      showPreview.value = false;
      saveProgressNow();
      event?.target?.blur?.();
      keepPlayerFocus();
      danmakuEngine?.seek?.();
      resetControlsTimer();
    }
    function notify(message) {
      toastText.value = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastText.value = ''; }, 4000);
    }
    function showOSD(message) {
      osdMessage.value = message;
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => { osdMessage.value = ''; }, 1000);
    }
    function fullscreenChanged() {
      const active = Boolean(typeof document !== 'undefined' && document.fullscreenElement);
      isFullscreen.value = active;
      if (!active) {
        fullscreenExitAt = Date.now();
        setControlsHidden(false);
        clearTimeout(controlsHideTimer);
      } else {
        resetControlsTimer();
      }
    }
    function reportClientLog(level, message, extra) {
      try {
        fetch('/api/client-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level, tag: 'ClientPlayer', message, extra })
        }).catch(() => {});
      } catch (_) {}
    }

    // 当前选集分组
    const currentGroup = ref({ start: 1, end: 30 });
    const streamRefreshTick = ref(0);
    let bytevc2Session = null;
    let bytevc2Fallback = null;
    let bytevc2FallbackActive = false;
    let streamAutoRetryVid = '';
    let streamAutoRetryCount = 0;
    const STREAM_AUTO_RETRY_LIMIT = 2;

    // 上游/CDN 瞬时错误（超时、跳转、网络抖动）：重试通常即可恢复，不必让用户手动点
    function isTransientStreamError(code) {
      return ['ECONNABORTED', 'ETIMEDOUT', 'ERR_BAD_RESPONSE', 'ERR_NETWORK', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'STREAM_ERROR'].includes(String(code || ''));
    }

    function tryAutoRetryStream(streamUrl, epIndex) {
      const ep = activeEpisodes.value.find(e => e.vid_index === epIndex);
      const vid = ep?.vid || '';
      if (streamAutoRetryVid !== vid) { streamAutoRetryVid = vid; streamAutoRetryCount = 0; }
      if (streamAutoRetryCount >= STREAM_AUTO_RETRY_LIMIT) return false;
      streamAutoRetryCount++;
      videoErrorMessage.value = '';
      isBuffering.value = true;
      reportClientLog('WARN', `视频源瞬时加载失败，自动重试 (${streamAutoRetryCount}/${STREAM_AUTO_RETRY_LIMIT}): vid=${vid}`);
      setTimeout(() => {
        if (activeEpisodeIndex.value !== epIndex || currentStreamUrl.value !== streamUrl) return;
        try { retryCurrentEpisode(); } catch (_) {}
      }, 600);
      return true;
    }

    function probeHevcSupportSync() {
      try {
        const probe = document?.createElement?.('video');
        if (!probe || typeof probe.canPlayType !== 'function') return true;
        return Boolean(
          probe.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') ||
          probe.canPlayType('video/mp4; codecs="hev1.1.6.L120.90"')
        );
      } catch (_) {
        return true;
      }
    }

    // 1.0.8 曾把「不支持 HEVC」持久化到本地存储，结果 HEVC-only 的剧每集都被迫整集
    // 转码（每集等 10–30 秒）。1.0.9 改为按集兜底，这里清掉旧版留下的标记。
    try { if (typeof localStorage !== 'undefined') localStorage.removeItem('hg-hevc-unsupported'); } catch (_) { /* ignore */ }

    // 1.1.9 起 HEVC 一律默认直出（与 jackotom 的「先播、失败才兜底」一致）：预检探测
    // （canPlayType / mediaCapabilities）在 Electron 里出了名的悲观，能硬解也常报不支持，
    // 旧逻辑据此把 hevcSupported 全局判死、每集强制 hevc=0 转码（起播等 10–30 秒）。
    // 现在探测只记日志作参考，不再影响选源；真正解不了的集由运行时失败路径按集兜底
    // （onVideoError code=3 / 画面 0x0 → engageHevcFallback，只切该集并预转下一集）。
    const hevcSupported = ref(true);
    const hevcProbeSync = probeHevcSupportSync();
    let hevcProbeAsync = '';
    let runtimeHevcFallbackTriggered = false;
    // 本次运行中已确认解码失败、需单独走兼容片源（hevc=0）的分集 vid（不跨重启持久化）
    const hevcFallbackVids = new Set();
    const hevcFallbackTick = ref(0);
    let hevcPrefetchTimer = null;

    function currentVid() {
      return activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value)?.vid || '';
    }

    function addHevcFallbackVid(vid) {
      if (vid && !hevcFallbackVids.has(vid)) { hevcFallbackVids.add(vid); hevcFallbackTick.value++; }
    }

    // 某集解码失败 → 只给这一集切兼容片源，并提前在后台转码下一集，切换时秒开
    function engageHevcFallback(reason) {
      const vid = currentVid();
      addHevcFallbackVid(vid);
      if (reason) reportClientLog('WARN', reason + '，本集已自动切换至兼容片源（hevc=0）');
      if (vid) scheduleNextTranscodePrefetch();
    }

    function scheduleNextTranscodePrefetch() {
      if (hevcPrefetchTimer) clearTimeout(hevcPrefetchTimer);
      hevcPrefetchTimer = setTimeout(() => {
        hevcPrefetchTimer = null;
        const next = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 1);
        if (next?.vid) fetch(`/api/prefetch/${encodeURIComponent(next.vid)}?full=1&hevc=0`, { method: 'POST' }).catch(() => {});
      }, 20000);
      hevcPrefetchTimer?.unref?.();
    }

    if (typeof navigator !== 'undefined' && typeof navigator.mediaCapabilities?.decodingInfo === 'function') {
      navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
          width: 1080,
          height: 1920,
          bitrate: 400000,
          framerate: 30
        }
      }).then(info => {
        // 仅留作诊断参考（随起播日志一并上报）：探测说不支持也不改变选源（见上方 1.1.9 说明）
        if (info) hevcProbeAsync = `supported=${String(info.supported)}, smooth=${String(info.smooth)}, powerEfficient=${String(info.powerEfficient)}`;
      }).catch(() => {});
    }

    // 播放直链构造（剧场与推荐共用同一套选源策略：MSE 优先、HEVC 默认直出、
    // 按集兜底 hevc=0、next_vid(s) 让服务端预取后续分集实现无感预加载）
    function buildStreamUrl(episodes, epIndex, refreshTick) {
      const ep = episodes.find(e => e.vid_index === epIndex);
      if (!ep || !ep.vid) return '';
      // 计算后续分集便于服务端批量拉取与无感预加载
      const nextEp1 = episodes.find(e => e.vid_index === epIndex + 1);
      const nextEp2 = episodes.find(e => e.vid_index === epIndex + 2);
      const nextEp3 = episodes.find(e => e.vid_index === epIndex + 3);
      const nextList = [nextEp1?.vid, nextEp2?.vid, nextEp3?.vid].filter(Boolean);
      const params = [];
      if (window.Bytevc2Stream?.supported()) params.push('mse=1');
      void hevcFallbackTick.value; // 订阅按集兜底集合的变化
      if (!hevcSupported.value || hevcFallbackVids.has(ep.vid)) params.push('hevc=0');
      if (nextEp1?.vid) params.push(`next_vid=${encodeURIComponent(nextEp1.vid)}`);
      if (nextList.length > 1) params.push(`next_vids=${encodeURIComponent(nextList.join(','))}`);
      if (refreshTick > 0) params.push(`refresh=${refreshTick}`);
      return `/api/stream/${ep.vid}${params.length ? '?' + params.join('&') : ''}`;
    }

    // 当前播放直链 (通过本地边下边解代理)
    const currentStreamUrl = computed(() => buildStreamUrl(activeEpisodes.value, activeEpisodeIndex.value, streamRefreshTick.value));

    const playedPercent = computed(() => {
      if (!duration.value || duration.value <= 0) return 0;
      return Math.min(100, (currentTime.value / duration.value) * 100);
    });

    // 分集按 30 集一组分组
    const episodeGroups = computed(() => {
      const total = activeEpisodes.value.length;
      if (total === 0) return [];
      const groups = [];
      const size = 30;
      for (let i = 1; i <= total; i += size) {
        groups.push({
          start: i,
          end: Math.min(i + size - 1, total)
        });
      }
      return groups;
    });

    // 当前分组下的集数列表
    const currentGroupEpisodes = computed(() => {
      const { start, end } = currentGroup.value;
      return activeEpisodes.value.filter(e => e.vid_index >= start && e.vid_index <= end);
    });

    // ================= 目录与数据获取 =================

    async function loadCatalog() {
      const request = ++catalogRequest;
      loadingCatalog.value = true;
      catalogError.value = null;
      try {
        const tab = currentTab.value;
        let url;
        if (submittedKeyword) {
          url = `/api/search?keyword=${encodeURIComponent(submittedKeyword)}&page=${currentPage.value}`;
        } else if (tab === 'history' || tab === 'favorites') {
          url = `/api/${tab}`;
        } else {
          const effectiveTab = rankMode.value && ['real-drama', 'comic-drama', 'ai-drama'].includes(tab) ? `hot-${tab}` : tab;
          url = `/api/catalog?category=${effectiveTab}&page=${currentPage.value}`;
        }
        const response = await fetch(url);
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== catalogRequest) return;
        if (Array.isArray(data)) {
          currentDramas.value = data.map(item => ({ ...item, watched_index: item.episode_index }));
          hasMore.value = false;
        } else {
          if (data.error || data.success === false) throw new Error(data.error || '加载失败');
          currentDramas.value = data.results || [];
          hasMore.value = !!data.hasMore;
        }
      } catch (err) {
        if (request !== catalogRequest) return;
        console.error('加载短剧列表失败:', err);
        catalogError.value = err.message || '加载短剧列表失败，请重试';
        currentDramas.value = [];
        hasMore.value = false;
      } finally {
        if (request === catalogRequest) loadingCatalog.value = false;
      }
    }

    function loadSearchHistory() {
      const revision = searchHistoryRevision;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history');
        if (!response.ok) throw new Error('搜索历史读取失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => {});
    }

    function updateSearchHistory(action, keyword = '') {
      if (action !== 'clear' && (!keyword || keyword.length > 200)) return;
      const revision = ++searchHistoryRevision;
      const rest = searchHistory.value.filter(item => item !== keyword);
      searchHistory.value = action === 'clear' ? [] : action === 'add' ? [keyword, ...rest].slice(0, 10) : rest;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, keyword })
        });
        if (!response.ok) throw new Error('搜索历史保存失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => { notify('搜索历史保存失败'); });
    }

    function selectSearchHistory(keyword) {
      searchKeyword.value = keyword;
      handleSearch();
    }

    function onSearchFocusOut(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) showSearchHistory.value = false;
    }

    async function handleSearch() {
      if (!searchKeyword.value.trim()) return;
      submittedKeyword = searchKeyword.value.trim();
      showSearchHistory.value = false;
      updateSearchHistory('add', submittedKeyword);
      currentTab.value = 'search';
      currentPage.value = 1;
      catalogError.value = null;
      leaveTheater();
      return loadCatalog();
    }

    function quickSearch(tag) {
      searchKeyword.value = tag;
      handleSearch();
    }

    function switchTab(tab) {
      currentTab.value = tab;
      rankMode.value = false;
      catalogError.value = null;
      leaveTheater();
      closeActorDetail();
      searchKeyword.value = '';
      submittedKeyword = '';
      if (tab === 'actors') {
        actorPage.value = 1;
        loadActorRankings();
      } else {
        // 切出剧星榜时立即使进行中的榜单请求失效，避免晚到数据污染
        actorRankingRequestId++;
        loadingActors.value = false;
        currentPage.value = 1;
        loadCatalog();
      }
    }

    function changePage(delta) {
      currentPage.value = Math.max(1, currentPage.value + delta);
      loadCatalog();
    }

    function goHome() {
      // 热门榜单被隐藏时，品牌点击落到第一个可见入口，不跳进已隐藏的页面
      if (isNavEntryVisible('hot-drama')) switchTab('hot-drama');
      else goToFirstVisibleNavEntry();
    }

    // ================= 剧星榜（演员排行榜）逻辑 =================

    async function loadActorRankings() {
      const requestId = ++actorRankingRequestId;
      const targetPage = actorPage.value;
      const targetGender = actorGender.value;
      loadingActors.value = true;
      try {
        const query = targetGender && targetGender !== 'all'
          ? `/api/actors/ranking?page=${targetPage}&limit=20&gender=${targetGender}`
          : `/api/actors/ranking?page=${targetPage}`;
        const response = await fetch(query);
        const data = await response.json();

        // 校验请求新鲜度：若已被新请求取代、已切出剧星榜、当前展示页码或筛选性别已变更，丢弃旧响应
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorPage.value !== targetPage || actorGender.value !== targetGender) {
          return;
        }

        if (!response.ok || !data.success || !Array.isArray(data.actors)) {
          throw new Error(data.error || `加载剧星榜失败 (${response.status})`);
        }
        actors.value = data.actors;
        actorRankDate.value = data.rank_date || '';
        actorHasMore.value = !!data.has_more;
      } catch (err) {
        if (requestId !== actorRankingRequestId || currentTab.value !== 'actors' || actorPage.value !== targetPage || actorGender.value !== targetGender) {
          return;
        }
        console.error('加载剧星榜失败:', err);
        notify(err.message || '剧星榜加载失败，请重试');
        if (actorPage.value > 1) {
          // 若跨页或会话失效失败，安全返回第 1 页并刷新
          actorPage.value = 1;
          await loadActorRankings();
          return;
        }
        actors.value = [];
        actorHasMore.value = false;
      } finally {
        if (requestId === actorRankingRequestId) {
          loadingActors.value = false;
        }
      }
    }

    function switchActorGender(gender) {
      if (actorGender.value === gender) return;
      actorGender.value = gender;
      actorPage.value = 1;
      loadActorRankings();
    }

    function changeActorPage(delta) {
      actorPage.value = Math.max(1, actorPage.value + delta);
      loadActorRankings();
      window.scrollTo?.({ top: 0, behavior: 'smooth' });
    }

    let lastFocusedBeforeActorModal = null;

    async function openActorDetail(actor) {
      if (!actor || !actor.actor_id) return;
      lastFocusedBeforeActorModal = typeof document !== 'undefined' ? document.activeElement : null;
      const requestId = ++currentActorRequestId;
      const targetActorId = String(actor.actor_id);

      activeActor.value = actor;
      activeActorDetail.value = null;
      actorWorks.value = [];
      actorWorksOffset.value = 0;
      actorWorksTotal.value = 0;
      actorWorksHasMore.value = false;
      loadingActorWorks.value = true;
      loadingMoreWorks.value = false;
      actorWorksError.value = '';
      reportClientLog('INFO', `打开演员主页: ${actor.name} (actorId=${targetActorId})`);

      nextTick(() => {
        if (typeof document?.querySelector === 'function') {
          const modal = document.querySelector('.actor-modal');
          const closeBtn = document.querySelector('.modal-close-btn');
          (closeBtn || modal)?.focus?.();
        }
      });

      try {
        const [detailRes, worksRes] = await Promise.allSettled([
          fetch(`/api/actors/${encodeURIComponent(targetActorId)}`).then(async r => {
            const json = await r.json();
            if (!r.ok || !json.success) throw new Error(json.error || `获取演员详情失败 (${r.status})`);
            return json;
          }),
          fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=0`).then(async r => {
            const json = await r.json();
            if (!r.ok || !json.success) throw new Error(json.error || `获取演员作品失败 (${r.status})`);
            return json;
          })
        ]);

        // 校验请求是否仍有效且仍属于当前打开的演员
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }

        if (detailRes.status === 'fulfilled' && detailRes.value?.success) {
          activeActorDetail.value = detailRes.value.actor;
          if (detailRes.value.actor?.avatar && activeActor.value) {
            activeActor.value.avatar = detailRes.value.actor.avatar;
          }
        }

        if (worksRes.status === 'fulfilled' && worksRes.value?.success) {
          const worksData = worksRes.value;
          actorWorks.value = worksData.works || [];
          actorWorksTotal.value = Number(worksData.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!worksData.has_more && actorWorks.value.length < actorWorksTotal.value;
          actorWorksError.value = '';
        } else {
          const errReason = worksRes.status === 'rejected' ? worksRes.reason?.message : (worksRes.value?.error || '作品列表加载失败');
          actorWorksError.value = errReason || '获取演员作品失败';
          actorWorks.value = [];
          actorWorksHasMore.value = false;
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          console.error('获取演员详情失败:', err);
          actorWorksError.value = err.message || '获取演员数据失败';
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingActorWorks.value = false;
        }
      }
    }

    async function loadMoreActorWorks() {
      if (!activeActor.value || loadingMoreWorks.value || !actorWorksHasMore.value) return;
      const requestId = currentActorRequestId;
      const targetActorId = String(activeActor.value.actor_id);
      const currentOffset = actorWorks.value.length;
      loadingMoreWorks.value = true;
      actorWorksError.value = '';

      try {
        const response = await fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=${currentOffset}`);
        const data = await response.json();
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }
        if (response.ok && data.success && Array.isArray(data.works)) {
          const existingIds = new Set(actorWorks.value.map(w => w.series_id));
          const newWorks = data.works.filter(w => !existingIds.has(w.series_id));
          actorWorks.value = [...actorWorks.value, ...newWorks];
          actorWorksTotal.value = Number(data.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!data.has_more && actorWorks.value.length < actorWorksTotal.value;
        } else {
          throw new Error(data.error || '加载更多作品失败');
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          console.error('加载更多作品失败:', err);
          notify(err.message || '加载更多作品失败，请重试');
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingMoreWorks.value = false;
        }
      }
    }

    async function retryLoadActorWorks() {
      if (!activeActor.value) return;
      const requestId = ++currentActorRequestId;
      const targetActorId = String(activeActor.value.actor_id);
      loadingActorWorks.value = true;
      actorWorksError.value = '';

      try {
        const response = await fetch(`/api/actors/${encodeURIComponent(targetActorId)}/works?count=20&offset=0`);
        const data = await response.json();
        if (requestId !== currentActorRequestId || !activeActor.value || String(activeActor.value.actor_id) !== targetActorId) {
          return;
        }
        if (response.ok && data.success && Array.isArray(data.works)) {
          actorWorks.value = data.works;
          actorWorksTotal.value = Number(data.total_count) || actorWorks.value.length;
          actorWorksOffset.value = actorWorks.value.length;
          actorWorksHasMore.value = !!data.has_more && actorWorks.value.length < actorWorksTotal.value;
          actorWorksError.value = '';
        } else {
          throw new Error(data.error || '获取演员作品失败');
        }
      } catch (err) {
        if (requestId === currentActorRequestId) {
          actorWorksError.value = err.message || '获取演员作品失败，请重试';
        }
      } finally {
        if (requestId === currentActorRequestId) {
          loadingActorWorks.value = false;
        }
      }
    }

    function closeActorDetail() {
      currentActorRequestId++;
      activeActor.value = null;
      activeActorDetail.value = null;
      actorWorks.value = [];
      actorWorksOffset.value = 0;
      actorWorksTotal.value = 0;
      actorWorksHasMore.value = false;
      actorWorksError.value = '';
      loadingActorWorks.value = false;
      loadingMoreWorks.value = false;
      if (lastFocusedBeforeActorModal && typeof lastFocusedBeforeActorModal.focus === 'function') {
        try { lastFocusedBeforeActorModal.focus(); } catch (_) {}
      }
      lastFocusedBeforeActorModal = null;
    }

    function onActorModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeActorDetail();
        return;
      }
      if (e.key === 'Tab' && typeof document?.querySelector === 'function') {
        const modal = document.querySelector('.actor-modal');
        if (!modal) return;
        const focusables = Array.from(modal.querySelectorAll(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href], input:not([disabled])'
        )).filter(el => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !modal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }

    let lastFocusedBeforeDramaModal = null;

    function openDramaDetail() {
      if (!activeSeries.value) return;
      if (typeof document !== 'undefined') {
        lastFocusedBeforeDramaModal = document.activeElement;
      }
      showDramaDetailModal.value = true;
      if (typeof nextTick === 'function') {
        nextTick(() => {
          const closeBtn = document?.querySelector?.('.drama-modal .modal-close-btn');
          closeBtn?.focus?.();
        });
      }
    }

    function closeDramaDetail() {
      showDramaDetailModal.value = false;
      if (lastFocusedBeforeDramaModal && typeof lastFocusedBeforeDramaModal.focus === 'function') {
        try { lastFocusedBeforeDramaModal.focus(); } catch (_) {}
      }
      lastFocusedBeforeDramaModal = null;
    }

    function openActorFromDrama(actor) {
      if (!actor || !actor.actor_id) return;
      closeDramaDetail();
      openActorDetail({
        actor_id: actor.actor_id,
        name: actor.name,
        avatar: actor.avatar,
        score: ''
      });
    }

    function onDramaModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeDramaDetail();
        return;
      }
      if (e.key === 'Tab' && typeof document?.querySelector === 'function') {
        const modal = document.querySelector('.drama-modal');
        if (!modal) return;
        const focusables = Array.from(modal.querySelectorAll(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href], input:not([disabled])'
        )).filter(el => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !modal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }

    function switchToRelatedActor(rel) {
      if (!rel || !rel.actor_id) return;
      openActorDetail({
        actor_id: rel.actor_id,
        name: rel.name,
        avatar: rel.avatar,
        intro: rel.intro,
        score: ''
      });
    }

    function playActorWork(work) {
      closeActorDetail();
      return openTheater(work);
    }

    function getRankChangeClass(change) {
      if (!change) return 'same';
      if (change.type === 1) return 'up';
      if (change.type === 2) return 'down';
      return 'same';
    }

    function onAvatarError(e) {
      e.target.src = '/assets/app-icon.png';
    }

    async function copyToClipboard(text, successMsg) {
      if (!text) return false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        } else if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
          const el = document.createElement('textarea');
          el.value = text;
          el.style.position = 'fixed';
          el.style.opacity = '0';
          document.body.appendChild(el);
          el.select();
          if (typeof document.execCommand === 'function') {
            document.execCommand('copy');
          }
          document.body.removeChild(el);
        }
        notify(successMsg || '已复制到剪贴板');
        return true;
      } catch (err) {
        console.warn('复制失败:', err);
        notify('复制失败，请手动选中文本复制');
        return false;
      }
    }

    async function copyDramaTitle() {
      const title = activeSeries.value?.series_title || '';
      if (!title) return;
      const ok = await copyToClipboard(title, `已复制剧名: 《${title}》`);
      if (ok) {
        titleCopied.value = true;
        clearTimeout(titleCopiedTimer);
        titleCopiedTimer = setTimeout(() => { titleCopied.value = false; }, 2000);
      }
    }

    const CHINESE_NUMS = {
      '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
      '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10
    };

    function parseChineseNumber(str) {
      if (!str) return null;
      str = String(str).trim();
      if (/^\d+$/.test(str)) return parseInt(str, 10);
      if (str.length === 1 && CHINESE_NUMS[str] !== undefined) return CHINESE_NUMS[str];
      if (str === '十') return 10;
      if (str.length === 2) {
        if (str[0] === '十' && CHINESE_NUMS[str[1]] !== undefined) return 10 + CHINESE_NUMS[str[1]];
        if (CHINESE_NUMS[str[0]] !== undefined && str[1] === '十') return CHINESE_NUMS[str[0]] * 10;
      }
      if (str.length === 3 && CHINESE_NUMS[str[0]] !== undefined && str[1] === '十' && CHINESE_NUMS[str[2]] !== undefined) {
        return CHINESE_NUMS[str[0]] * 10 + CHINESE_NUMS[str[2]];
      }
      return null;
    }

    const SEASON_PATTERNS = [
      /[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*(?:Season|S)\s*([0-9]+)[）)】\s]*$/i,
      /[（(【]\s*([0-9]+)\s*[）)】]$/i
    ];

    function parseSeasonInfo(rawTitle) {
      if (!rawTitle || typeof rawTitle !== 'string') {
        return { baseTitle: '', seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
      }
      const title = rawTitle.trim();
      for (const pattern of SEASON_PATTERNS) {
        const match = title.match(pattern);
        if (match) {
          const num = parseChineseNumber(match[1]);
          if (num && num > 0 && num <= 100) {
            const rawBase = title.slice(0, match.index).trim();
            const baseTitle = rawBase.replace(/[\s:：·_—\-]+$/, '').trim() || rawBase;
            if (baseTitle) {
              return { baseTitle, seasonNum: num, seasonLabel: `第${num}季`, isExplicit: true };
            }
          }
        }
      }
      const cleaned = title.replace(/[\s:：·_—\-]+$/, '').trim() || title;
      return { baseTitle: cleaned, seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
    }

    function normalizeBaseTitle(title) {
      return (title || '')
        .trim()
        .toLowerCase()
        .replace(/[：:]/g, ':')
        .replace(/[，,]/g, ',')
        .replace(/[！!]/g, '!')
        .replace(/[？?]/g, '')
        .replace(/[“”"']/g, '')
        .replace(/\s+/g, '');
    }

    async function fetchRelatedSeasons(series) {
      if (!series || !series.series_title) {
        relatedSeasons.value = [];
        seriesBaseTitle.value = '';
        return;
      }
      const requestId = ++currentSeasonsRequest;
      const { baseTitle, seasonNum, seasonLabel, isExplicit } = parseSeasonInfo(series.series_title);
      seriesBaseTitle.value = baseTitle;

      const currentItem = {
        series_id: series.series_id,
        series_title: series.series_title,
        cover: series.cover,
        total: series.episodes?.length || series.total,
        social_info: series.social_info,
        tags: series.tags,
        seasonNum,
        seasonLabel,
        isExplicit
      };

      const cached = seasonsCache.get(baseTitle);
      if (cached && Array.isArray(cached) && cached.length > 0) {
        relatedSeasons.value = cached;
        return;
      }

      isCheckingSeasons.value = true;
      try {
        const res1 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=1`).then(r => r.json());
        if (requestId !== currentSeasonsRequest) return;
        let list = Array.isArray(res1?.results) ? [...res1.results] : [];

        if (res1?.hasMore && list.length >= 5) {
          try {
            const res2 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=2`).then(r => r.json());
            if (requestId === currentSeasonsRequest && Array.isArray(res2?.results)) {
              list = list.concat(res2.results);
            }
          } catch (_) {}
        }
        if (requestId !== currentSeasonsRequest) return;

        const normBase = normalizeBaseTitle(baseTitle);
        const seenIds = new Set();
        const result = [];

        seenIds.add(currentItem.series_id);
        result.push(currentItem);

        const addSeasonCandidate = (item) => {
          if (!item || !item.series_id || seenIds.has(item.series_id)) return;
          const parsed = parseSeasonInfo(item.series_title);
          const itemNormBase = normalizeBaseTitle(parsed.baseTitle);

          if (itemNormBase === normBase || (normBase.length >= 4 && itemNormBase.includes(normBase))) {
            seenIds.add(item.series_id);
            result.push({
              series_id: item.series_id,
              series_title: item.series_title,
              cover: item.cover,
              total: item.total,
              social_info: item.social_info,
              tags: item.tags,
              seasonNum: parsed.seasonNum,
              seasonLabel: parsed.seasonLabel,
              isExplicit: parsed.isExplicit
            });
          }
        };

        // 必须严格按季升序排好序: 1, 2, 3, ..., N
        const sortSeasons = () => {
          result.sort((a, b) => {
            if (a.seasonNum !== b.seasonNum) return a.seasonNum - b.seasonNum;
            if (a.isExplicit && !b.isExplicit) return -1;
            if (!a.isExplicit && b.isExplicit) return 1;
            return (b.total || 0) - (a.total || 0);
          });
        };

        for (const item of list) addSeasonCandidate(item);

        // 每次都调系列组接口补全再取并集：1.2.5 只在拼接 ≤1 季时才补，
        // 但官网搜索失败回退到 App 搜索时，拼接常正好是当前季 + 第 1 季
        // = 2 季，刚好越过阈值、一次补全都没调，弹窗里就永远只有 2 季。
        // 补全接口内部已按 series_id 去重，多调一次只多一次请求。
        try {
          const extra = await fetch(`/api/series/${encodeURIComponent(series.series_id)}/seasons?baseTitle=${encodeURIComponent(baseTitle)}`).then(r => r.json());
          if (requestId === currentSeasonsRequest && Array.isArray(extra?.results)) {
            for (const item of extra.results) {
              addSeasonCandidate({
                series_id: item.series_id,
                series_title: item.series_title,
                cover: item.cover,
                total: item.episode_count ?? item.total,
                social_info: item.social_info,
                tags: item.tags
              });
            }
          }
        } catch (_) {}
        if (requestId !== currentSeasonsRequest) return;

        sortSeasons();

        // 同系列封面兜底：个别季没封面时用同系列已有的第一张顶上，不要留空白。
        const fallbackCover = result.map(s => s.cover).find(Boolean) || '';
        if (fallbackCover) {
          for (const season of result) if (!season.cover) season.cover = fallbackCover;
        }

        seasonsCache.set(baseTitle, result);
        relatedSeasons.value = result;
      } catch (err) {
        if (requestId !== currentSeasonsRequest) return;
        console.warn('获取系列各季失败:', err);
        relatedSeasons.value = [currentItem];
      } finally {
        if (requestId === currentSeasonsRequest) {
          isCheckingSeasons.value = false;
        }
      }
    }

    function selectSeason(season) {
      if (!season || !season.series_id) return;
      if (season.series_id === activeSeries.value?.series_id && viewMode.value === 'theater') {
        closeSeasonsModal();
        return;
      }
      closeSeasonsModal();
      closeDramaDetail();
      sidebarTab.value = 'episodes';
      return openTheater(season);
    }

    function openSeasonsModal() {
      showSeasonsModal.value = true;
      if (typeof nextTick === 'function') {
        nextTick(() => {
          const modal = document?.querySelector?.('.seasons-modal');
          modal?.focus?.();
        });
      }
    }

    function closeSeasonsModal() {
      showSeasonsModal.value = false;
      keepPlayerFocus();
    }

    function onSeasonsModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeSeasonsModal();
      }
    }

    function searchSeriesGlobally(keyword) {
      closeSeasonsModal();
      closeDramaDetail();
      leaveTheater();
      searchKeyword.value = keyword || seriesBaseTitle.value;
      handleSearch();
    }

    function openSeasonsModalFromDetail() {
      closeDramaDetail();
      openSeasonsModal();
    }

    // 列表页直达系列全季：不用先进详情/播放页，点开卡片按钮即可选季
    async function openSeasonsModalForDrama(drama) {
      if (!drama || !drama.series_id) return;
      relatedSeasons.value = [];
      openSeasonsModal();
      await fetchRelatedSeasons(drama);
    }

    // ================= 沉浸式剧场与播放逻辑 =================

    function resetPlayback() {
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      runtimeHevcFallbackTriggered = false;
      lastNearEndPrefetch = 0;
      if (hevcPrefetchTimer) { clearTimeout(hevcPrefetchTimer); hevcPrefetchTimer = null; }
      stopDanmakuAnimation();
      danmakuKey = '';
      progressReady = false;
      pendingResumeSec = 0;
      currentTime.value = 0;
      duration.value = 0;
      bufferedPercent.value = 0;
      isPlaying.value = false;
    }

    function leaveTheater() {
      theaterRequest++;
      saveProgressNow();
      if (videoEl.value && typeof videoEl.value.pause === 'function') videoEl.value.pause();
      resetPlayback();
      videoResolution.value = { width: 0, height: 0 };
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      showDramaDetailModal.value = false;
      showSeasonsModal.value = false;
      sidebarTab.value = 'episodes';
      viewMode.value = 'catalog';
      applyLightsOffClass();
      if (navigator.mediaSession) { navigator.mediaSession.playbackState = 'none'; navigator.mediaSession.metadata = null; }
    }

    async function openTheater(drama) {
      const request = ++theaterRequest;
      videoErrorMessage.value = '';
      isBuffering.value = true;
      reportClientLog('INFO', `打开短剧剧场: 《${drama.series_title || ''}》(seriesId=${drama.series_id})`);
      try {
        // 从观看历史/收藏恢复时带 resume=1：首拉分集为空时服务端绕过缓存补拉一次
        const resumeQuery = ['history', 'favorites'].includes(currentTab.value) ? '?resume=1' : '';
        const detail = await fetch(`/api/series/${encodeURIComponent(drama.series_id)}${resumeQuery}`).then(r => r.json());
        if (request !== theaterRequest) return;
        if (!detail || !detail.episodes || detail.episodes.length === 0) {
          throw new Error(detail?.error || '获取该短剧分集失败，请重试');
        }

        saveProgressNow();
        if (videoEl.value) videoEl.value.pause();
        resetPlayback();
        catalogScrollTop = window.scrollY || 0;
        if (!detail.intro && drama?.description) {
          detail.intro = drama.description;
        }
        if ((!detail.tags || detail.tags.length === 0) && Array.isArray(drama?.tags)) {
          detail.tags = drama.tags;
        }
        activeSeries.value = detail;
        fetchRelatedSeasons(detail);
        const watched = detail.saved_progress?.watched_indexes || [detail.saved_progress?.episode_index];
        watchedMap.value.set(detail.series_id, new Set(watched.filter(index => Number.isInteger(index) && index > 0)));
        activeEpisodes.value = detail.episodes;
        isFavorited.value = !!detail.is_favorite;

        // 计算初始选集分组
        const groups = episodeGroups.value;
        currentGroup.value = groups[0] || { start: 1, end: 30 };

        // 默认恢复上次观看进度或第一集
        let targetIndex = detail.episodes[0].vid_index;
        let resumeSec = 0;
        if (detail.saved_progress) {
          targetIndex = Number(detail.saved_progress.episode_index) || 1;
          resumeSec = Number(detail.saved_progress.position_sec) || 0;
        }

        if (!detail.episodes.some(ep => ep.vid_index === targetIndex)) {
          targetIndex = detail.episodes[0].vid_index;
          resumeSec = 0;
        }
        activeEpisodeIndex.value = targetIndex;
        loadDanmaku();
        // 定位所属分组
        const matchedGroup = groups.find(g => targetIndex >= g.start && targetIndex <= g.end);
        if (matchedGroup) currentGroup.value = matchedGroup;

        pendingResumeSec = resumeSec;
        viewMode.value = 'theater';
        applyLightsOffClass();

        await nextTick();
        keepPlayerFocus();
        if (videoEl.value) {
          videoEl.value.play().catch(e => {
            console.log('自动播放需要用户交互唤醒:', e.message);
            isBuffering.value = false;
          });
        }
      } catch (err) {
        if (request !== theaterRequest) return;
        console.error('打开剧场失败:', err);
        notify('加载剧集失败: ' + err.message);
        isBuffering.value = false;
      }
    }

    function closeTheater() {
      leaveTheater();
      if (['history', 'favorites'].includes(currentTab.value)) loadCatalog();
      nextTick(() => window.scrollTo?.(0, catalogScrollTop));
    }

    function switchEpisode(ep) {
      if (activeEpisodeIndex.value === ep.vid_index) return;
      saveProgressNow();
      resetPlayback();
      videoErrorMessage.value = '';
      streamRefreshTick.value = 0;
      isBuffering.value = true;
      activeEpisodeIndex.value = ep.vid_index;
      loadDanmaku();
      currentTime.value = 0;



      nextTick(() => {
        if (videoEl.value) {
          videoEl.value.currentTime = 0;
          videoEl.value.play().catch(e => {
            console.log('播放被策略拦截，等待用户交互:', e.message);
            isBuffering.value = false;
          });
        }
        keepPlayerFocus();
      });
    }

    function playPrevEpisode() {
      if (activeEpisodeIndex.value <= 1) return;
      const prev = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value - 1);
      if (prev) {
        // 同步分组
        const group = episodeGroups.value.find(g => prev.vid_index >= g.start && prev.vid_index <= g.end);
        if (group) currentGroup.value = group;
        switchEpisode(prev);
      }
    }

    function playNextEpisode() {
      if (activeEpisodeIndex.value >= activeEpisodes.value.length) return;
      const next = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value + 1);
      if (next) {
        // 同步分组
        const group = episodeGroups.value.find(g => next.vid_index >= g.start && next.vid_index <= g.end);
        if (group) currentGroup.value = group;
        switchEpisode(next);
      }
    }

    function togglePlay() {
      if (!videoEl.value) return;
      if (videoEl.value.paused) {
        videoEl.value.play().catch(console.error);
      } else {
        videoEl.value.pause();
      }
      keepPlayerFocus();
    }

    function seekByClick(e) {
      if (!videoEl.value || !duration.value) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const targetPercent = Math.max(0, Math.min(1, clickX / rect.width));
      videoEl.value.currentTime = targetPercent * duration.value;
      keepPlayerFocus();
    }

    function changeSpeed(event) {
      if (videoEl.value) {
        videoEl.value.playbackRate = parseFloat(playbackRate.value);
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function changeVolume(event) {
      if (videoEl.value) {
        videoEl.value.volume = parseFloat(volume.value);
        isMuted.value = (videoEl.value.volume === 0);
        videoEl.value.muted = isMuted.value;
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function toggleMute() {
      if (!videoEl.value) return;
      isMuted.value = !isMuted.value;
      savePreferences({ isMuted: isMuted.value });
      videoEl.value.muted = isMuted.value;
      keepPlayerFocus();
    }

    // 画面自适应模式: 'contain' (完整居中) | 'cover' (铺满视口)
    const fitMode = ref('contain');
    function toggleFitMode() {
      fitMode.value = fitMode.value === 'contain' ? 'cover' : 'contain';
      savePreferences({ fitMode: fitMode.value });
      keepPlayerFocus();
    }

    // 单击播放/暂停，双击切换全屏 (250ms 消抖防冲突)
    let videoClickTimer = null;
    function handleVideoClick() {
      if (videoClickTimer) {
        clearTimeout(videoClickTimer);
        videoClickTimer = null;
        toggleFullscreen();
      } else {
        videoClickTimer = setTimeout(() => {
          videoClickTimer = null;
          togglePlay();
        }, 250);
      }
    }

    function toggleFullscreen() {
      if (!videoEl.value) return;
      if (!document.fullscreenElement) {
        const target = videoEl.value.closest?.('.player-container') || videoEl.value;
        target.requestFullscreen().catch(err => {
          notify('全屏模式调用失败: ' + err.message);
        });
      } else {
        document.exitFullscreen().catch(console.error);
      }
      keepPlayerFocus();
    }

    // 画中画：Chromium / Electron 原生 Picture-in-Picture，视频在独立置顶小窗继续播放
    const isPictureInPicture = ref(false);
    const pipSupported = typeof document !== 'undefined'
      && 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled;
    function onEnterPictureInPicture() {
      isPictureInPicture.value = true;
      // 画中画开启后主画面不再重复播放：暂停 Anime4K 画布逐帧绘制（渲染器保留），
      // 主区域改由 .pip-placeholder 遮罩提示，退出画中画时恢复绘制。
      if (enhanceRenderer) {
        cancelEnhanceFrames();
        enhanceActive.value = false;
        enhanceSuspendedByPip = true;
      }
    }
    function onLeavePictureInPicture() {
      isPictureInPicture.value = false;
      const wasSuspended = enhanceSuspendedByPip;
      enhanceSuspendedByPip = false;
      if (!enhanceEnabled.value) return;
      if (wasSuspended && enhanceRenderer && enhanceVideo === videoEl.value) {
        enhanceActive.value = true;
        scheduleEnhanceFrames();
      } else if (!enhanceRenderer) {
        startEnhance();
      }
    }
    async function togglePictureInPicture() {
      const video = videoEl.value;
      if (!video) return;
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else if (!pipSupported || video.disablePictureInPicture) {
          notify('当前环境不支持画中画');
          return;
        } else {
          await video.requestPictureInPicture();
          showOSD('画中画已开启');
        }
      } catch (err) {
        console.error('画中画切换失败:', err);
        notify('画中画调用失败: ' + err.message);
      }
      keepPlayerFocus();
    }

    // 在线更新检查：启动时拉取 GitHub 仓库的 latest.json，有更高版本时提示下载新版 zip
    const updateInfo = ref(null);
    // 1.1.9：启动检查发现新版本时直接弹出的模态框（不只是被动横幅，避免漏看）
    const updateModalVisible = ref(false);
    // 上次自动更新的结果提示（安装脚本写的结果文件）：失败必须让用户看见，不再无声失败
    const updateResultNotice = ref('');
    async function checkLastUpdateResult() {
      try {
        const res = await fetch('/api/system/update/result', { cache: 'no-store' });
        if (!res.ok) return;
        const { result } = await res.json();
        if (!result || !result.time) return;
        const seenKey = 'hg-update-result-seen';
        let seen = '';
        try { seen = localStorage.getItem(seenKey) || ''; } catch (_) { /* ignore */ }
        if (seen === result.time) return;
        if (result.ok === false) {
          updateResultNotice.value = `上次自动更新到 v${result.version || '?'} 失败：${result.message || '未知原因'}。可点上方横幅的「立即更新」重试，或用「手动下载」。`;
        } else if (result.ok === true && result.version) {
          try { localStorage.setItem(seenKey, result.time); } catch (_) { /* ignore */ }
          notify(`已更新到 v${result.version}`);
        }
      } catch (_) { /* 结果文件不存在或服务未就绪时静默 */ }
    }
    function dismissUpdateResult() {
      updateResultNotice.value = '';
      try {
        // 记住已读的失败结果时间，下次启动不再重复提示同一条
        fetch('/api/system/update/result', { cache: 'no-store' }).then(r => r.json()).then(({ result }) => {
          if (result?.time) { try { localStorage.setItem('hg-update-result-seen', result.time); } catch (_) { /* ignore */ } }
        }).catch(() => {});
      } catch (_) { /* ignore */ }
    }
    function isNewerVersion(remote, local) {
      const r = String(remote || '').split('.').map(n => parseInt(n, 10) || 0);
      const l = String(local || '').split('.').map(n => parseInt(n, 10) || 0);
      for (let i = 0; i < Math.max(r.length, l.length); i++) {
        if ((r[i] || 0) > (l[i] || 0)) return true;
        if ((r[i] || 0) < (l[i] || 0)) return false;
      }
      return false;
    }
    // latest.json 多源获取：raw.githubusercontent 在部分网络下不可达，依次尝试
    // GitHub API → jsDelivr CDN → raw 域名，任一成功即可。
    async function fetchLatestInfo() {
      const apiRes = await fetch('https://api.github.com/repos/Ruizoy/hongguo-open-player/contents/latest.json', { cache: 'no-store' }).catch(() => null);
      if (apiRes && apiRes.ok) {
        const data = await apiRes.json();
        if (data && data.content) {
          const binary = atob(String(data.content).replace(/\s/g, ''));
          const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
          return JSON.parse(new TextDecoder().decode(bytes));
        }
      }
      for (const url of [
        'https://cdn.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
        'https://fastly.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
        'https://gcore.jsdelivr.net/gh/Ruizoy/hongguo-open-player@main/latest.json',
        'https://raw.githubusercontent.com/Ruizoy/hongguo-open-player/main/latest.json',
      ]) {
        const res = await fetch(url, { cache: 'no-store' }).catch(() => null);
        if (res && res.ok) return res.json();
      }
      throw new Error('latest unavailable');
    }
    async function queryUpdate() {
      const versionRes = await fetch('/api/system/version');
      if (!versionRes.ok) throw new Error('version unavailable');
      const { version } = await versionRes.json();
      if (!version) throw new Error('version unavailable');
      try {
        const latest = await fetchLatestInfo();
        return { version, latest };
      } catch (_) {
        // 渲染层直连失败时改走本地服务端代查（另一条网络路径）兜底
        const checkRes = await fetch('/api/system/update/check', { cache: 'no-store' }).catch(() => null);
        if (checkRes && checkRes.ok) {
          const data = await checkRes.json();
          if (data && data.latest) return { version, latest: data.latest };
        }
        throw new Error('latest unavailable');
      }
    }
    async function checkForUpdate() {
      try {
        const { version, latest } = await queryUpdate();
        // 测试版（版本号含 test）关闭自动更新检查：避免被正式通道 latest.json「更新」回正式版
        if (String(version).includes('test')) return;
        if (latest && latest.version && latest.zip && isNewerVersion(latest.version, version)) {
          updateInfo.value = { version: latest.version, zip: latest.zip, notes: latest.notes || '' };
          updateModalVisible.value = true;
        }
      } catch (_) { /* 离线或仓库不可达时静默 */ }
    }
    async function checkForUpdateFromMenu() {
      showAppMenu.value = false;
      notify('正在检查更新…');
      try {
        const { version, latest } = await queryUpdate();
        if (String(version).includes('test')) { notify('当前为测试版 v' + version + '，已关闭更新检查'); return; }
        if (latest && latest.version && latest.zip && isNewerVersion(latest.version, version)) {
          updateInfo.value = { version: latest.version, zip: latest.zip, notes: latest.notes || '' };
          notify('发现新版本 v' + latest.version + '，点页面上方横幅的「立即更新」即可自动完成');
        } else {
          notify('已是最新版本（v' + version + '）');
        }
      } catch (_) {
        notify('检查更新失败，请确认网络后重试');
      }
    }
    function openUpdateDownload() {
      if (updateInfo.value?.zip) window.open(updateInfo.value.zip, '_blank');
    }
    function dismissUpdate() { updateInfo.value = null; updateModalVisible.value = false; }
    function dismissUpdateModal() { updateModalVisible.value = false; }
    function confirmUpdateFromModal() { updateModalVisible.value = false; startAutoUpdate(); }
    // 一键更新：服务端在后台下载并校验更新包，完成后由程序自己安装（不拉起任何外部脚本），装完自动重新打开（1.1.9 起 app.relaunch()）。
    const updatePhase = ref('idle'); // idle | downloading | verifying | ready | applying | done | error | manual
    const updateProgress = ref(0);
    // 更新红点与菜单状态（移植自上游 9.9.5 侧边栏「检查更新」常驻入口）：
    // 有新版本时汉堡按钮与菜单项亮红点，下载/校验/安装中菜单项显示进度状态。
    const updateBadgeVisible = computed(() => !!updateInfo.value);
    const updateMenuLabel = computed(() => {
      if (updatePhase.value === 'downloading') return `正在下载更新 ${updateProgress.value}%`;
      if (updatePhase.value === 'verifying') return '正在校验更新包…';
      if (updatePhase.value === 'applying' || updatePhase.value === 'ready') return '正在安装更新…';
      if (updatePhase.value === 'done') return '更新已安装，即将重启';
      if (updateInfo.value) return `检查更新（有新版本 v${updateInfo.value.version}）`;
      return '检查更新';
    });
    const updateError = ref('');
    let updatePollTimer = null;
    function stopUpdatePolling() {
      if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
    }
    async function pollUpdateStatus() {
      try {
        const res = await fetch('/api/system/update/status');
        if (!res.ok) return;
        const data = await res.json();
        updatePhase.value = data.phase || 'idle';
        updateProgress.value = data.progress || 0;
        if (data.phase === 'ready') {
          stopUpdatePolling();
          notify('更新下载完成，正在安装（大约半分钟）…');
          updatePhase.value = 'applying';
          const applyRes = await fetch('/api/system/update/apply', { method: 'POST' }).catch(() => null);
          const applyData = applyRes ? await applyRes.json().catch(() => null) : null;
          if (applyData && applyData.phase === 'done') {
            updatePhase.value = 'done';
            notify('更新已安装，播放器将自动重新打开');
          } else {
            updatePhase.value = 'error';
            updateError.value = (applyData && applyData.error) || '安装失败';
            notify('自动更新失败：' + updateError.value + '，可改用手动下载');
          }
        } else if (data.phase === 'error') {
          stopUpdatePolling();
          updateError.value = data.error || '更新失败';
          notify('自动更新失败：' + updateError.value + '，可改用手动下载');
        } else if (data.phase === 'manual') {
          stopUpdatePolling();
          updatePhase.value = 'idle';
          openUpdateDownload();
        }
      } catch (_) { /* 网络抖动时下一轮继续轮询 */ }
    }
    async function startAutoUpdate() {
      if (['downloading', 'verifying', 'applying', 'done'].includes(updatePhase.value)) return;
      updateError.value = '';
      updatePhase.value = 'downloading';
      updateProgress.value = 0;
      try {
        const res = await fetch('/api/system/update/start', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '更新启动失败');
        if (data.phase === 'manual') { updatePhase.value = 'idle'; openUpdateDownload(); return; }
        if (data.phase === 'idle') { notify('已是最新版本'); updatePhase.value = 'idle'; return; }
        stopUpdatePolling();
        updatePollTimer = setInterval(pollUpdateStatus, 800);
        pollUpdateStatus();
      } catch (err) {
        updatePhase.value = 'error';
        updateError.value = err.message || '更新启动失败';
        notify('自动更新失败：' + updateError.value + '，可改用手动下载');
      }
    }
    // Anime4K 2x 画质增强：WebGPU 实时超分，只增强播放画面，不影响片源与下载
    const enhanceEnabled = ref(false);
    const enhanceActive = ref(false);
    let enhanceRenderer = null;
    let enhanceVideo = null;
    let enhanceStarting = false;
    let enhanceSuspendedByPip = false;
    let enhanceFrameHandle = 0;
    let enhanceUseRvfc = false;
    function cancelEnhanceFrames() {
      if (enhanceUseRvfc && enhanceVideo?.cancelVideoFrameCallback && enhanceFrameHandle) {
        try { enhanceVideo.cancelVideoFrameCallback(enhanceFrameHandle); } catch (_) { /* ignore */ }
      }
      if (enhanceFrameHandle && !enhanceUseRvfc) cancelAnimationFrame(enhanceFrameHandle);
      enhanceFrameHandle = 0;
    }
    function stopEnhanceRender() {
      cancelEnhanceFrames();
      if (enhanceRenderer) { try { enhanceRenderer.dispose(); } catch (_) { /* ignore */ } }
      enhanceRenderer = null;
      enhanceVideo = null;
      enhanceActive.value = false;
      enhanceSuspendedByPip = false;
    }
    function failEnhance(message) {
      enhanceEnabled.value = false;
      savePreferences({ enhanceEnabled: false });
      stopEnhanceRender();
      if (message) notify(message);
    }
    function scheduleEnhanceFrames() {
      const video = enhanceVideo;
      if (!video || !enhanceRenderer) return;
      const step = async () => {
        if (!enhanceRenderer || enhanceVideo !== video) return;
        try {
          await enhanceRenderer.draw();
        } catch (err) {
          failEnhance(err.message || 'Anime4K 增强失败；已恢复原画');
          return;
        }
        if (!enhanceRenderer || enhanceVideo !== video) return;
        if (typeof video.requestVideoFrameCallback === 'function') {
          enhanceUseRvfc = true;
          enhanceFrameHandle = video.requestVideoFrameCallback(step);
        } else {
          enhanceUseRvfc = false;
          enhanceFrameHandle = requestAnimationFrame(step);
        }
      };
      if (typeof video.requestVideoFrameCallback === 'function') {
        enhanceUseRvfc = true;
        enhanceFrameHandle = video.requestVideoFrameCallback(step);
      } else {
        enhanceUseRvfc = false;
        enhanceFrameHandle = requestAnimationFrame(step);
      }
    }
    async function startEnhance() {
      const video = videoEl.value;
      const canvas = enhanceCanvas.value;
      if (!video || !canvas || enhanceRenderer || enhanceStarting) return;
      if (document.pictureInPictureElement) return; // 画中画中不启动增强，退出后由 onLeavePictureInPicture 补启
      if (!video.videoWidth || !video.videoHeight) return; // 等元数据就绪后由 onLoadedMetadata 再试
      if (!window.AnimeEnhance) { failEnhance('Anime4K 组件未加载；已恢复原画'); return; }
      enhanceStarting = true;
      try {
        const renderer = await window.AnimeEnhance.createAnime4KRenderer(video, canvas, {
          onError: (err) => failEnhance(err.message),
        });
        if (!enhanceEnabled.value || videoEl.value !== video) { renderer.dispose(); return; }
        enhanceRenderer = renderer;
        enhanceVideo = video;
        enhanceActive.value = true;
        scheduleEnhanceFrames();
        showOSD('Anime4K 2x 已开启');
      } catch (err) {
        failEnhance(err.message || 'Anime4K 启动失败；已恢复原画');
      } finally {
        enhanceStarting = false;
      }
    }
    function toggleEnhance() {
      enhanceEnabled.value = !enhanceEnabled.value;
      savePreferences({ enhanceEnabled: enhanceEnabled.value });
      if (enhanceEnabled.value) {
        if (videoEl.value && !videoEl.value.videoWidth) showOSD('Anime4K 2x 将在画面就绪后开启');
        startEnhance();
      } else {
        stopEnhanceRender();
        showOSD('Anime4K 2x 已关闭');
      }
      keepPlayerFocus();
    }
    // 切换分集会替换 <video> 元素：先释放旧渲染器，新元素元数据就绪后按开关状态自动重启
    watch(videoEl, (newEl, oldEl) => {
      if (oldEl && newEl !== oldEl && enhanceRenderer) stopEnhanceRender();
    });

    async function toggleFavCurrent() {
      if (!activeSeries.value) return;
      try {
        const res = await fetch('/api/favorites/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: activeSeries.value.series_id,
            series_title: activeSeries.value.series_title,
            cover: activeSeries.value.cover,
            episode_count: activeSeries.value.total
          })
        }).then(r => r.json());
        if (res.error) throw new Error(res.error);
        isFavorited.value = !!res.is_favorite;
      } catch (err) {
        console.error('收藏切换失败:', err);
        notify('收藏保存失败，请稍后重试');
      } finally {
        keepPlayerFocus();
      }
    }

    // ================= 播放器事件回调 =================

    function onPlay(event) {
      if (event && event.target !== videoEl.value) return;
      isPlaying.value = true;
      loadDanmaku();
      startDanmakuAnimation();
      danmakuEngine?.play?.();
      markWatched(activeEpisodeIndex.value);
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
      isBuffering.value = false;
      reportClientLog('INFO', `播放器起播: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集（HEVC 预检仅参考: canPlayType=${hevcProbeSync ? '支持' : '不支持'}${hevcProbeAsync ? `, mediaCapabilities ${hevcProbeAsync}` : ''}；默认直出，失败按集兜底）`);
      resetControlsTimer();
    }

    function checkVideoDimensionsFallback(video) {
      if (!video || !hevcSupported.value || runtimeHevcFallbackTriggered) return false;
      if (bytevc2Session || bytevc2FallbackActive) return false;
      if (typeof video.videoWidth !== 'number' || typeof video.videoHeight !== 'number') return false;
      if ((video.videoWidth > 0 && video.videoHeight > 0) || !(Number(video.duration) > 0)) return false;
      runtimeHevcFallbackTriggered = true;
      if (Number(video.currentTime) > 0) pendingResumeSec = Number(video.currentTime);
      isBuffering.value = true;
      reportClientLog('WARN', '检测到视频画面尺寸为 0x0，当前环境可能不支持 HEVC 解码，自动切换至兼容片源或转码播放');
      addHevcFallbackVid(currentVid());
      scheduleNextTranscodePrefetch();
      if (typeof nextTick === 'function') {
        nextTick(() => {
          videoEl.value?.play?.().catch(() => {});
        });
      }
      return true;
    }

    function onCanPlay(event) {
      if (event && event.target !== videoEl.value) return;
      streamAutoRetryVid = '';
      streamAutoRetryCount = 0;
      if (checkVideoDimensionsFallback(videoEl.value)) return;
      isBuffering.value = false;
      if (videoEl.value?.videoWidth && videoEl.value?.videoHeight) {
        videoResolution.value = {
          width: videoEl.value.videoWidth,
          height: videoEl.value.videoHeight
        };
      }
    }

    function onPause(event) {
      if (event && event.target !== videoEl.value) return;
      isPlaying.value = false;
      danmakuEngine?.pause?.();
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
      saveProgressNow();
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
    }

    function onLoadedMetadata(event) {
      if (event && event.target !== videoEl.value) return;
      if (videoEl.value) {
        progressReady = true;
        duration.value = videoEl.value.duration || 0;
        if (videoEl.value.videoWidth && videoEl.value.videoHeight) {
          videoResolution.value = {
            width: videoEl.value.videoWidth,
            height: videoEl.value.videoHeight
          };
        }
        videoEl.value.volume = Number(volume.value);
        videoEl.value.muted = isMuted.value;
        if (navigator.mediaSession && typeof MediaMetadata !== 'undefined') {
          navigator.mediaSession.metadata = new MediaMetadata({ title: `${activeSeries.value?.series_title || ''} · 第 ${activeEpisodeIndex.value} 集`, artist: '红果开源播放器' });
        }
        reportClientLog('INFO', `视频元数据解析就绪: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集, 时长=${formatTime(duration.value)}, 画面=${videoEl.value.videoWidth || 0}x${videoEl.value.videoHeight || 0}`);
        videoEl.value.playbackRate = parseFloat(playbackRate.value);
        if (pendingResumeSec > 0 && pendingResumeSec < duration.value) {
          try {
            videoEl.value.currentTime = pendingResumeSec;
            danmakuEngine?.seek?.();
          } catch (e) {
            console.warn('恢复历史播放位置失败:', e);
          }
        }
        pendingResumeSec = 0;
        if (enhanceEnabled.value) startEnhance();
      }
    }

    function onTimeUpdate(event) {
      if (isScrubbing.value) return;
      if (event && event.target !== videoEl.value) return;
      if (videoEl.value) {
        currentTime.value = videoEl.value.currentTime || 0;
        const rate = Number(videoEl.value.playbackRate) || 1;
        const remaining = (duration.value - currentTime.value) / rate;
        if (isPlaying.value && Number.isFinite(remaining) && remaining > 0 && remaining <= 45 && Date.now() - lastNearEndPrefetch >= 20000) {
          const next = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 1);
          if (next?.vid) {
            lastNearEndPrefetch = Date.now();
            const next2 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 2);
            const next3 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 3);
            const next4 = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value + 4);
            const followVids = [next2?.vid, next3?.vid, next4?.vid].filter(Boolean);
            const queryParams = [];
            if (followVids.length) queryParams.push(`next_vids=${encodeURIComponent(followVids.join(','))}`);
            if (!hevcSupported.value) queryParams.push('hevc=0');
            // 当前集在走转码兜底时，让服务端把下一集整集提前转好，切换秒开
            const curVid = activeEpisodes.value.find(ep => ep.vid_index === activeEpisodeIndex.value)?.vid;
            if (!hevcSupported.value || (curVid && hevcFallbackVids.has(curVid))) queryParams.push('full=1');
            const query = queryParams.length ? `?${queryParams.join('&')}` : '';
            fetch(`/api/prefetch/${encodeURIComponent(next.vid)}${query}`, { method: 'POST' }).catch(() => {});
          }
        }
        // 计算缓冲进度
        if (videoEl.value.buffered.length > 0 && duration.value > 0) {
          const bufferedEnd = videoEl.value.buffered.end(videoEl.value.buffered.length - 1);
          bufferedPercent.value = Math.min(100, (bufferedEnd / duration.value) * 100);
        }
      }
    }

    function onEnded(event) {
      if (event && event.target !== videoEl.value) return;
      console.log('[Player] 本集播放完成，正在无感自动切入下一集...');
      playNextEpisode();
    }

    async function onVideoError(e) {
      isBuffering.value = false;
      if (e?.target && e.target !== videoEl.value) return;
      if (bytevc2Session && bytevc2Fallback) { bytevc2Fallback(); return; }
      const code = videoEl.value?.error?.code;
      const message = videoEl.value?.error?.message || '';
      if (bytevc2FallbackActive) {
        reportClientLog('ERROR', `ByteVC2 完整转换播放失败: code=${code}, message=${message}`);
        videoErrorMessage.value = 'ByteVC2 视频转换或播放失败，请重试本集';
        return;
      }
      if (code !== 4) reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
      if (code === 3) {
        // 解码失败且本集仍在走 HEVC 片源：只给这一集改走兼容片源重试（服务端走渐进
        // 转码，几秒起播），并预转码下一集；不全局禁用 HEVC——全局禁用会让 HEVC-only
        // 的剧每集都整集转码、等 10–30 秒。本集已在兼容模式下仍失败才展示提示。
        const vid = currentVid();
        if (hevcSupported.value && !runtimeHevcFallbackTriggered && vid && !hevcFallbackVids.has(vid)) {
          runtimeHevcFallbackTriggered = true;
          engageHevcFallback('视频解码失败（code=3），判定本集片源编码与当前环境不兼容');
          videoErrorMessage.value = '';
          isBuffering.value = true;
          if (typeof nextTick === 'function') {
            nextTick(() => { videoEl.value?.play?.().catch(() => {}); });
          }
          return;
        }
        videoErrorMessage.value = '视频解码失败；请重试或更换分集，Windows 用户请确认已安装 HEVC 视频扩展';
      } else if (code === 4) {
        videoErrorMessage.value = '视频源加载或格式异常；请检查网络/代理设置，或重试切换分集';
        const streamUrl = currentStreamUrl.value;
        const currentEpIndex = activeEpisodeIndex.value;
        if (streamUrl) {
          try {
            const probeRes = await fetch(streamUrl, {
              method: 'GET',
              headers: { Range: 'bytes=0-0' }
            });
            if (!probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              const errData = await probeRes.json().catch(() => null);
              if (activeEpisodeIndex.value !== currentEpIndex || currentStreamUrl.value !== streamUrl) return;
              if (errData?.code !== 'BYTEVC2_PROGRESSIVE') reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
              if (errData?.code === 'BYTEVC2_PROGRESSIVE' && window.Bytevc2Stream?.supported() && Number(errData.duration) > 0) {
                videoErrorMessage.value = '';
                isBuffering.value = true;
                const video = videoEl.value;
                const progressiveUrl = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=stream');
                bytevc2Session?.stop();
                bytevc2Fallback = () => {
                  if (video !== videoEl.value || currentStreamUrl.value !== streamUrl) return;
                  reportClientLog('WARN', 'ByteVC2 分片播放失败，回退至完整转换');
                  const position = video.currentTime || 0;
                  pendingResumeSec = position;
                  bytevc2Session?.stop();
                  bytevc2Session = null;
                  bytevc2Fallback = null;
                  bytevc2FallbackActive = true;
                  video.src = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=buffered');
                  video.load();
                  video.play().catch(() => {});
                };
                try {
                  bytevc2Session = window.Bytevc2Stream.start(video, progressiveUrl, Number(errData.duration), bytevc2Fallback);
                } catch (_) { bytevc2Fallback(); return; }
                video.play().catch(() => {});
              } else if (errData?.code === 'EMPTY_RESPONSE' || /返回空响应/.test(errData?.error || '')) {
                videoErrorMessage.value = '上游接口返回空响应，可能是当前设备鉴权受限；请点击右上角菜单中的“生成新的设备ID”后重试';
              } else if (errData?.code === 'DEVICE_REGISTRATION_FAILED' || /匿名播放设备注册失败|ERR_NETWORK/i.test(errData?.error || '')) {
                videoErrorMessage.value = '播放设备注册受阻（ERR_NETWORK）；请检查网络连接、代理软件（Clash/去广告规则）或 DNS 设置';
                reportClientLog('WARN', '播放器源探测提示: 设备注册受阻（ERR_NETWORK），已展示网络/代理排查指引');
              } else if (errData?.code === 'SECURITY_BLOCKED') {
                videoErrorMessage.value = '视频源地址未通过安全检查；请切换分集重试';
              } else if (errData?.code === 'UNSUPPORTED_BYTEVC2') {
                videoErrorMessage.value = '本集使用 ByteVC2 编码，当前播放器暂不支持';
              } else if (errData?.code === 'UNSUPPORTED_HEVC') {
                videoErrorMessage.value = errData.error || '当前设备不支持 HEVC (H.265) 硬件解码，且本集暂无兼容片源';
              } else if (errData?.code === 'BYTEVC2_TRANSCODER_UNAVAILABLE' || errData?.code === 'BYTEVC2_TRANSCODE_FAILED') {
                videoErrorMessage.value = errData.error || 'ByteVC2 视频转换失败，请重试';
              } else if (isTransientStreamError(errData?.code) && tryAutoRetryStream(streamUrl, currentEpIndex)) {
                return;
              } else if (errData?.error) {
                videoErrorMessage.value = `${errData.error}；请检查网络或重试切换分集`;
              } else if (!errData && tryAutoRetryStream(streamUrl, currentEpIndex)) {
                return;
              }
            } else if (probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
              tryAutoRetryStream(streamUrl, currentEpIndex);
            }
          } catch (_) {
            if (activeEpisodeIndex.value === currentEpIndex && typeof navigator !== 'undefined' && navigator.onLine === false) {
              videoErrorMessage.value = '网络连接已断开，请检查网络设置后重试';
            } else if (activeEpisodeIndex.value === currentEpIndex) {
              tryAutoRetryStream(streamUrl, currentEpIndex);
            }
          }
        }
      } else if (code === 2) {
        videoErrorMessage.value = '视频流读取中断（网络或取流异常）；请点击“重试本集”或切换分集';
      } else {
        videoErrorMessage.value = '视频加载失败，请检查网络后重试';
      }
    }

    function retryCurrentEpisode() {
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      videoErrorMessage.value = '';
      streamRefreshTick.value++;
      if (videoEl.value) {
        videoEl.value.load();
        videoEl.value.play().catch(console.error);
      }
    }

    // ================= 推荐（竖屏推荐流，1.2.0-test1 测试功能） =================
    // 交互照红果官方 App 首页：全屏竖滑、滑块即一部剧、自动连播、上下滑换剧。
    // test5 起按剧种拆两个流（见 FEED_KIND_DEFS）：漫剧推荐 = comic-drama + ai-drama
    // 两分类交替合并，真人剧推荐 = real-drama 单分类；数据源仍是首页同款
    // /api/catalog?category=<分类>&page=N（{results, hasMore}），
    // 详情走 /api/series/:id（与剧场共用 saved_progress / 收藏 / 进度上报接口与数据格式）。
    // 播放不另起一套：选源用同一个 buildStreamUrl（HEVC 默认直出、按集 hevc=0 兜底、
    // next_vid(s) 服务端预取），ByteVC2 渐进播放与按集兜底集合 hevcFallbackVids 均与剧场共用。
    // 播放器实例只保留 前/当前/后 三个滑块的 <video>（模板按 isFeedSlot 挂载），
    // 窗口外的滑块只剩封面图，滑走的视频暂停、卸载时停掉其 ByteVC2 会话。
    const feedItems = ref([]);
    const feedIndex = ref(0);
    const feedPage = ref(0);
    const feedHasMore = ref(false);
    const feedLoading = ref(false);
    const feedError = ref('');
    const feedStageEl = ref(null);
    const feedViewEl = ref(null);
    const feedVideoEls = new Map(); // series_id -> <video>（仅窗口内滑块）
    let feedRequest = 0;
    let feedActivated = false;
    let feedClickTimer = null;

    // ===== 1.2.0-test5：推荐按剧种拆成两个独立信息流（漫剧优先） =====
    // 「漫剧推荐」= 精品漫剧(comic-drama) + AI 短剧(ai-drama) 两分类目录池交替合并；
    // 「真人剧推荐」= 真人短剧(real-drama) 单分类目录池。两流的候选池 / 落点 / 分页各自
    // 独立（feedPools 按 kind 缓存整池，切流时落点重置到新流第一部并起播）；口味画像与
    // 已看完 / 追一半集合是同一份本地数据（loadFeedTaste 按当前池重算），排序只在各自池内做。
    const FEED_KIND_DEFS = {
      comic: { label: '漫剧推荐', categories: ['comic-drama', 'ai-drama'] },
      real: { label: '真人剧推荐', categories: ['real-drama'] }
    };
    const feedKind = ref('comic'); // 默认流 = 漫剧推荐（导航第一位，启动直达）
    const feedKindLabel = computed(() => FEED_KIND_DEFS[feedKind.value].label);
    const feedPools = { comic: null, real: null }; // kind -> { items, page, hasMore }

    // ===== 1.2.0-test4：transform 位移式切换（弃用原生滚动 + scroll-snap） =====
    // test3 的原生滚动在真机上（真实解码 + 全屏合成）过渡是「跳着走」的、静止时滑块与
    // 视口对不齐还会露边——本版照抖音 Web 的路子换成位移式：滑块在舞台内绝对定位堆叠，
    // 位置只由 feedVisualIndex（浮点）决定，静止时恰为 feedIndex（整数、与舞台严丝合缝），
    // 切换时由 rAF 以 easeOutCubic 在相邻整数间插值，每帧只改 transform（合成层动画，
    // 不触发重排、不经滚动容器、没有滚动条）。feedIndex 只在动画落点才变更
    // （finishFeedTransition → setFeedIndex），挂载/激活口径与 test3 落点口径一致。
    const feedVisualIndex = ref(0); // 浮点视觉位置：静止时 == feedIndex，动画期间在整数间插值
    const feedTargetIndex = ref(0); // 动画目的地（静止时 == feedIndex）
    const feedAnimating = ref(false);
    let feedAnimRaf = 0;
    let feedAnimToken = 0;
    let feedWheelAccum = 0;
    let feedWheelDecayTimer = null;
    const FEED_ANIM_MS = 320; // 单步切换动画时长
    const FEED_WHEEL_THRESHOLD = 50; // 滚轮累积过此阈值（px 量级）才触发一次切换

    // ===== 1.2.0-test3：暂停修复 / 暂停闪现图标 / 虚化背景小图 =====
    // 暂停失效根因（探针实测）：暂停触发的重渲染让模板内联 ref 函数换了身份，Vue 随即
    // 重入 ref 回调，registerFeedVideo 见「当前剧 + 已暂停」又 play() 把暂停撤销。
    // 修法：ref 回调按 item 用 WeakMap 缓存成稳定函数（身份不变，Vue 不再重入），
    // 且 registerFeedVideo 对同一元素的重复注册直接 no-op（双保险）。
    const feedVideoRefCache = new WeakMap();
    function feedVideoRefFor(item) {
      if (!item) return () => {};
      let fn = feedVideoRefCache.get(item);
      if (!fn) {
        // 闭包记住自己挂载的那个元素：卸载回调只给 null、不给旧元素，
        // 凭 series_id 回表查会停错对象（见 unregisterFeedVideo 的说明）。
        let myEl = null;
        fn = (el) => {
          if (el) { myEl = el; registerFeedVideo(item, el); }
          else { unregisterFeedVideo(item, myEl); myEl = null; }
        };
        feedVideoRefCache.set(item, fn);
      }
      return fn;
    }

    // 暂停/继续切换时画面中央闪现的 ⏸/▶ 图标（key 自增以便连按时重启动画）
    const feedFlash = ref({ icon: '', key: 0 });
    let feedFlashTimer = null;
    function flashFeedIcon(icon) {
      feedFlash.value = { icon, key: feedFlash.value.key + 1 };
      if (feedFlashTimer) clearTimeout(feedFlashTimer);
      feedFlashTimer = setTimeout(() => {
        feedFlashTimer = null;
        feedFlash.value = { icon: '', key: feedFlash.value.key };
      }, 580);
    }

    // 虚化背景改走 CDN 小图：封面 URL 自带 ~tplv-shrink:640:0 模板，改成 48 宽后
    // 只有约 2KB，拉伸铺满天然是糊的——彻底去掉每帧重算的全幅 blur(30px) 滤镜（卡顿主因）。
    // 小图加载失败（bgTinyFailed）或 URL 无模板参数时回退原图（无滤镜，略锐但不黑屏）。
    function feedTinyCoverUrl(cover) {
      if (!cover) return '';
      return /~tplv-shrink:\d+:\d+/.test(cover) ? cover.replace(/~tplv-shrink:\d+:\d+/, '~tplv-shrink:48:0') : '';
    }
    function feedBgSrc(item) {
      if (!item) return '';
      // test6：帧背景已回退（捕获返黑/采样异常）→ 背景改用原图封面全量展示：
      // 48px 小图 + opacity 压暗正是 test5 里「偏暗封面看着仍像黑带」的来源，
      // 回退态另有 .is-fallback 提亮兜底（见 app.css）
      if (item.frameBgFailed) return item.cover;
      if (!item.bgTinyFailed) {
        const tiny = feedTinyCoverUrl(item.cover);
        if (tiny) return tiny;
      }
      return item.cover;
    }
    function onFeedBgError(item, event) {
      if (item && !item.bgTinyFailed && feedTinyCoverUrl(item.cover)) {
        item.bgTinyFailed = true; // 小图挂了：回退原图，不落占位图（背景不能空）
        return;
      }
      onImageError(event);
    }

    // ===== 1.2.0-test7 退役说明：帧背景整套（采样/黑帧检测/虚化背景/诊断行）在 feed 内停用 =====
    // Rui 最终口径：横屏 cover 铺满没有留白可填；竖屏恢复 test1 的纯色深底、明确不要
    // 填充。本节以下函数（drawFeedFrameBg / resetFeedFrameBg / feedBgSrc / 采样节拍 /
    // 诊断文案）保留代码与单测，但模板不再渲染背景层、采样器不再启动，线上不启用。
    //
    // ===== 1.2.0-test5：环境光背景改用当前视频帧本身（治横屏剧上下纯黑带） =====
    // test3/test4 的封面小图虚化有个死角：横屏剧按宽贴合后，舞台上下两条带里透出的
    // 封面背景本身偏暗、个别剧封面回退占位图更是近黑，等于没铺——Rui 红箭头指的就是
    // 这两条纯黑带。改法照抖音 / YouTube 环境光：当前滑块的 <video> 以小画布（96×54）
    // 低帧率采样绘满整个舞台当背景，放大天然糊化、颜色永远跟正在播的画面走，结构上
    // 不可能再出现黑带（竖屏剧两侧填充同理换成帧背景）。封面虚化保留为首帧出来前的
    // 占位，帧背景就绪（frameBgReady）后淡入接替；某条流画不到 canvas（源限制等）
    // 置 frameBgFailed 回退封面虚化并记一笔日志，不静默黑着。
    const feedCanvasEls = new Map(); // series_id -> <canvas>（仅窗口内滑块）
    const feedCanvasRefCache = new WeakMap();
    function feedCanvasRefFor(item) {
      if (!item) return () => {};
      let fn = feedCanvasRefCache.get(item);
      if (!fn) {
        fn = (el) => registerFeedCanvas(item, el);
        feedCanvasRefCache.set(item, fn);
      }
      return fn;
    }
    function registerFeedCanvas(item, el) {
      if (!item) return;
      if (el) feedCanvasEls.set(item.series_id, el);
      else feedCanvasEls.delete(item.series_id);
    }
    function feedCanvasEl(item) {
      return item ? feedCanvasEls.get(item.series_id) || null : null;
    }

    // 单步采样：把 item 的 video 当前帧绘满它的小画布。成功置 frameBgReady（模板据此
    // 淡入帧背景层）；抛错（跨源限制等）置 frameBgFailed 并记日志，该剧自此回退封面虚化。
    //
    // test6 像素自检（test5 的盲区）：drawImage 对「捕获返黑」的帧不抛错——某些 Windows
    // 环境下硬解帧（HEVC/MediaFoundation、overlay 合成）的 canvas 捕获就是纯黑，test5
    // 只认抛错、把黑画布当成功置 ready，黑画布（在封面层之上）反过来把上下带盖成纯黑，
    // 与 Rui 真机「画面在播、上下带纯黑」逐字吻合（诊断 harness 路径 D 已复现）。
    // 本版口径：每次绘制后回读 96×54 像素自检——
    //   - 回读被拒（画布受限）→ frameBgVerifyOff：画布照常显示，只关自检，不误杀；
    //   - 连续 FEED_BG_BLACK_STREAK 次采样近纯黑、且视频时间确在前进 → 判定捕获返黑，
    //     置 frameBgFailed（原因「黑帧」）、frameBgReady 复位，回退提亮封面；
    //   - 片头淡入/暗场只要中间有一帧不黑就清零计数，正常内容不会误触。
    const FEED_BG_BLACK_STREAK = 30; // ≈2.7s @90ms，淡入/转场黑场到不了这个长度
    function drawFeedFrameBg(item) {
      if (!item || item.frameBgFailed) return false;
      const video = feedVideoEl(item);
      const canvas = feedCanvasEl(item);
      if (!video || !canvas) return false;
      if (video.readyState < 2 || !(video.videoWidth > 0) || !(video.videoHeight > 0)) return false;
      let ctx;
      try {
        ctx = canvas.getContext('2d');
        if (!ctx) return false;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      } catch (err) {
        item.frameBgFailed = true;
        item.frameBgFailReason = '采样异常';
        reportClientLog('WARN', `推荐帧背景采样失败，回退封面虚化: 《${item.series_title}》 ${err?.message || err}`);
        return false;
      }
      if (!item.frameBgReady) item.frameBgReady = true;
      item.frameBgSamples = (item.frameBgSamples || 0) + 1;
      if (!item.frameBgVerifyOff && typeof ctx.getImageData === 'function') {
        let stats = null;
        try {
          const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let sum = 0, dark = 0, n = 0;
          for (let i = 0; i < d.length; i += 4) {
            sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
            if (d[i] < 12 && d[i + 1] < 12 && d[i + 2] < 12) dark++;
            n++;
          }
          if (n > 0) stats = { mean: sum / n, darkRatio: dark / n };
        } catch (_) {
          item.frameBgVerifyOff = true; // 画布受限：背景照常显示，只是不再像素自检
        }
        if (stats) {
          item.frameBgMean = Math.round(stats.mean);
          const nowT = video.currentTime || 0;
          if (stats.mean < 6 && stats.darkRatio >= 0.97) {
            if (!item.frameBgBlackStreak) item.frameBgBlackSince = nowT;
            item.frameBgBlackStreak = (item.frameBgBlackStreak || 0) + 1;
            if (item.frameBgBlackStreak >= FEED_BG_BLACK_STREAK && nowT - (item.frameBgBlackSince || 0) >= 1.5) {
              item.frameBgFailed = true;
              item.frameBgFailReason = '黑帧';
              item.frameBgReady = false;
              reportClientLog('WARN', `推荐帧背景捕获持续返黑（视频在播但采样帧为纯黑），回退封面虚化: 《${item.series_title}》`);
              return false;
            }
          } else {
            item.frameBgBlackStreak = 0;
          }
        }
      }
      return true;
    }

    // 流来源变化（重建流/切集/按集兜底/渐进回退）后帧背景状态清零重采：
    // 捕获特性跟流走（HEVC 直出返黑不代表 hevc=0 转码流也返黑），不许一次失败毒死后续
    function resetFeedFrameBg(item) {
      if (!item) return;
      item.frameBgReady = false;
      item.frameBgFailed = false;
      item.frameBgFailReason = '';
      item.frameBgSamples = 0;
      item.frameBgMean = null;
      item.frameBgBlackStreak = 0;
      item.frameBgBlackSince = 0;
      item.frameBgVerifyOff = false;
    }

    // test6：视频元素缩到「画面本身」的矩形（按 videoWidth/Height 在滑块内 contain 居中），
    // 不再铺满整个滑块。元素铺满时，留白带是元素内部的 letterbox——在 Windows 硬件
    // overlay（MPO）合成下这块区域会被涂成不透明黑，把下面的帧背景/封面背景整条盖住
    // （VM 软件合成下 letterbox 透明，test5 的合成采样才没量出来）。元素只占画面矩形后，
    // 带子在物理上就不属于视频元素了，任何合成路径都盖不住背景层。
    //
    // test7 分流（Rui 拍板）：横屏（vw > vh）改走 cover 矩形——元素盒按 max 比例放大到
    // 全覆盖舞台、居中，溢出由滑块 overflow:hidden 裁掉，上下带从根上不存在（舞台约
    // 1.88:1 对 16:9 只裁左右约 5%，字幕居中不受影响）；竖屏/方形（vw <= vh）维持
    // test6 的 contain 矩形居中，两侧就是舞台本身的纯色深底——test7 起竖屏不再做任何
    // 填充（封面虚化/帧背景采样均已退役，见下方采样器退役说明）。方向落到
    // item.feedLayout（'cover' / 'contain'），模板据此给封面占位层切 cover 样式。
    function clearFeedVideoBox(video) {
      if (!video || !video.style) return;
      for (const p of ['left', 'top', 'width', 'height', 'right', 'bottom']) video.style.removeProperty(p);
    }
    function layoutFeedVideo(item) {
      const video = feedVideoEl(item);
      if (!video || !video.style) return;
      const slide = video.parentElement;
      const vw = video.videoWidth || 0, vh = video.videoHeight || 0;
      const sw = slide ? slide.clientWidth : 0, sh = slide ? slide.clientHeight : 0;
      if (!(vw > 0) || !(vh > 0) || !(sw > 0) || !(sh > 0)) { clearFeedVideoBox(video); if (item) item.feedLayout = ''; return; }
      const cover = vw > vh;
      const scale = cover ? Math.max(sw / vw, sh / vh) : Math.min(sw / vw, sh / vh);
      const w = Math.round(vw * scale), h = Math.round(vh * scale);
      video.style.left = Math.round((sw - w) / 2) + 'px';
      video.style.top = Math.round((sh - h) / 2) + 'px';
      video.style.width = w + 'px';
      video.style.height = h + 'px';
      video.style.right = 'auto';
      video.style.bottom = 'auto';
      if (item) item.feedLayout = cover ? 'cover' : 'contain';
    }

    // test6 帧背景诊断（仅 test 版显示，见模板 .feed-diag）：当前滑块帧背景的真实状态——
    // 采样中（帧数/均值）/ 已回退封面（原因）/ 等待首帧，Rui 截图即可判读，不再来回猜
    const feedDiagVisible = computed(() => String(appVersion.value || '').includes('test'));
    const feedDiagText = computed(() => {
      const item = currentFeedItem.value;
      if (!item) return '';
      if (item.frameBgFailed) return `帧背景 已回退封面 · ${item.frameBgFailReason || '采样失败'}`;
      if ((item.frameBgSamples || 0) > 0) {
        return `帧背景 采样中 · ${item.frameBgSamples}帧` + (item.frameBgMean != null ? ` · 均值${item.frameBgMean}` : '');
      }
      return '帧背景 等待首帧';
    });

    // 采样节拍：约 11fps（90ms），只采当前滑块、且只在真播放时采（暂停 / 结束 / 离开
    // 推荐自动停采）；暂停时最后一帧留在画布上，背景不会闪没。成本红线：96×54 的
    // drawImage、无像素回读，不吃 test4 的帧预算（冒烟帧数据对照为据）。
    const FEED_BG_SAMPLE_MS = 90;
    let feedBgTimer = null;
    function tickFeedFrameBg() {
      if (viewMode.value !== 'feed') return;
      const item = currentFeedItem.value;
      if (!item) return;
      const video = feedVideoEl(item);
      if (!video || video.paused || video.ended) return;
      drawFeedFrameBg(item);
    }
    function startFeedBgSampler() {
      if (feedBgTimer || typeof setInterval !== 'function') return;
      feedBgTimer = setInterval(tickFeedFrameBg, FEED_BG_SAMPLE_MS);
      if (feedBgTimer && typeof feedBgTimer.unref === 'function') feedBgTimer.unref();
    }
    function stopFeedBgSampler() {
      if (feedBgTimer) { clearInterval(feedBgTimer); feedBgTimer = null; }
    }

    // test6：窗口尺寸变化（缩放/全屏）后所有滑块的视频元素按新舞台尺寸重排画面矩形
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        if (viewMode.value !== 'feed') return;
        for (const item of feedItems.value) layoutFeedVideo(item);
      });
    }

    // ===== 推荐流本地个性化（1.2.0-test2）：只用本机现成数据，不依赖任何上游推荐接口 =====
    // 口味画像 = 观影历史（权重 1）+ 收藏（权重 3）的题材/标签频次（标签来自目录结果与详情）；
    // 已看完的剧剔除出流、追一半的剧加权靠前（进流后本就按 saved_progress 续播）；
    // 历史+收藏不足 FEED_COLD_MIN 条视为冷启动：不剔除、不按口味排，仅对热门池纯洗牌。
    // 1.2.1：池子初始化时洗一次牌（每次启动顺序不同）。
    // 1.2.4：追一半的不再硬置顶（旧口径 +10000 稳定置顶、置顶块不参与洗牌，
    // 同一部天天排第一）；改走加权随机里的适度加分，仍倾向靠前，但首部每天会变。
    const FEED_INIT_PAGES = 3;   // 首屏预拉页数：先把候选池做大，再在池上重排
    const FEED_INIT_POOL = 30;   // 首屏候选池目标（达到即停，不必拉满 FEED_INIT_PAGES 页）
    const FEED_MIN_POOL = 5;     // 剔除看完后池子低于此数时，按目录原序回补看完的剧至此数
    const FEED_COLD_MIN = 3;     // 冷启动阈值（历史+收藏条数）
    // 1.2.4：追一半的剧不再硬置顶（旧口径 +10000 稳定置顶导致同一部天天钉在第一位）。
    // 改为加权随机里的适度加分：仍明显倾向靠前，但首部每天会变。
    const FEED_IN_PROGRESS_BOOST = 5; // 追一半的加权分（与口味分同量级，不压过随机性）
    const FEED_SILENT_RETRIES = 2; // 终局失败先静默重建流重试的次数（偶发失败在这一层救回，不出错误卡）
    const feedTaste = {
      ready: false,
      cold: true,
      profile: new Map(),      // tag -> 权重
      finishedIds: new Set(),  // 已看完（String(series_id)）
      inProgressIds: new Set() // 追一半（String(series_id)）
    };
    // 1.2.1「划过不记」：推荐流内同一部剧在同一次打开期间实际起播过 ≥2 集（不同集号）
    // 才允许写观影历史/续播进度；只看 1 集（哪怕整集看完）划走不记。本就有历史记录
    // （saved_progress）的剧不受门槛影响，续播写入照常。范围仅限推荐流，剧场不受影响。
    const FEED_HISTORY_MIN_EPISODES = 2;
    const feedPlayedEps = new Map();  // series_id -> Set(epIndex)：本次打开内推荐流起播过的集
    const feedHistoryArmed = new Set(); // series_id：已达门槛（或本就有记录），saveFeedProgress 放行

    // 点赞数格式化：原始值可能是数字或带单位字符串；纯数字过万转「x.x万」
    function formatLikeCount(value) {
      const raw = String(value ?? '').trim();
      if (!raw) return '';
      const num = Number(raw.replace(/,/g, ''));
      if (Number.isFinite(num)) { if (num <= 0) return ''; }
      else return /\d/.test(raw) ? raw : '';
      if (num >= 10000) return `${(num / 10000).toFixed(1).replace(/\.0$/, '')}万`;
      return String(Math.round(num));
    }

    function makeFeedItem(drama) {
      return {
        series_id: drama.series_id,
        series_title: drama.series_title || '',
        cover: drama.cover || '',
        description: drama.description || '',
        tags: Array.isArray(drama.tags) ? drama.tags : [],
        episode_count: drama.episode_count || 0,
        // 点赞数（上游 9.9.1 沉浸刷剧点赞数补齐）：目录数据带 social_info 时先用，
        // 详情拉到后再以详情的 social_info.like_count 为准；没有就不显示，不编数。
        likeCount: drama.social_info?.like_count || '',
        detail: null,
        episodes: [],
        epIndex: 0,
        feedLayout: '', // test7：layoutFeedVideo 按当前集画面方向落值 'cover'（横屏铺满）/ 'contain'（竖屏居中）；未布局前为空串
        bgTinyFailed: false,
        frameBgReady: false,
        frameBgFailed: false,
        frameBgFailReason: '',
        frameBgSamples: 0,
        frameBgMean: null,
        frameBgBlackStreak: 0,
        frameBgBlackSince: 0,
        frameBgVerifyOff: false,
        intro: '',
        fav: false,
        error: '',
        needsTap: false,
        playing: false,
        frameShown: false,
        reloading: false,
        retryToken: 0,
        detailFinished: false,
        feedScore: 0,
        switchedAt: 0,
        t: 0,
        d: 0,
        refreshTick: 0,
        retryCount: 0,
        resumeSec: 0,
        detailLoading: false,
        bvcSession: null,
        bvcFallback: null,
        bvcFallbackActive: false,
        fallbackTriggered: false
      };
    }

    const currentFeedItem = computed(() => feedItems.value[feedIndex.value] || null);

    function isFeedSlot(i) {
      // test3 落点挂载口径（test4 沿用）：滑块与 <video> 只渲染在「落点」窗口（feedIndex ±1），
      // 切换动画过程中不挂载新视频、不起新解码——动画开始时滑入方向的预热只拉详情数据
      // （preheatFeedItem），落点（setFeedIndex → activateFeedItem）后才挂载起播，
      // 避免动画中途多路全屏视频抢合成/解码。动画目的地恒为落点 ±1，必在窗口内。
      return Math.abs(i - feedIndex.value) <= 1;
    }

    // 滑块定位：绝对定位 + translate3d 位移。百分比相对滑块自身高度，而滑块高度 == 舞台
    // 高度，所以 (i - feedVisualIndex) * 100% 恰好是「第 i 个滑块相对当前视觉位置的偏移」；
    // 静止时当前滑块偏移 0、与舞台逐像素重合，不存在旧滚动机制的露边/接缝。
    function feedSlideStyle(i) {
      return { transform: `translate3d(0, ${(i - feedVisualIndex.value) * 100}%, 0)` };
    }

    function feedStreamUrl(item) {
      if (!item || !item.detail || !item.episodes.length) return '';
      void hevcFallbackTick.value; // 按集兜底集合变化时重算 URL（hevc=0）
      return buildStreamUrl(item.episodes, item.epIndex, item.refreshTick);
    }

    function feedVideoEl(item) {
      return item ? feedVideoEls.get(item.series_id) || null : null;
    }

    async function feedCatalogCategoryPage(category, page) {
      const res = await fetch(`/api/catalog?category=${category}&page=${page}`);
      if (!res.ok) throw new Error(`加载失败 (${res.status})`);
      const data = await res.json();
      if (data.error || data.success === false) throw new Error(data.error || '加载失败');
      return data;
    }

    // 当前流的一页候选：真人流直接取 real-drama 分页；漫剧流把精品漫剧与 AI 短剧
    // 同页号的结果逐条交替合并（a0,b0,a1,b1,…），两类谁也不会把另一类挤没；
    // 合并时按 series_id 去重（一部剧可能同时挂在两个分类里）。
    // 漫剧流中单个分类失败时降级为只用另一个分类，两边都失败才抛错（首屏才会落错误态）。
    async function feedCatalogPage(page) {
      const categories = FEED_KIND_DEFS[feedKind.value].categories;
      if (categories.length === 1) return feedCatalogCategoryPage(categories[0], page);
      const settled = await Promise.all(categories.map(c =>
        feedCatalogCategoryPage(c, page).then(data => ({ data })).catch(err => ({ err }))));
      const okPages = settled.filter(s => s.data).map(s => s.data);
      if (okPages.length === 0) throw settled[0].err || new Error('加载失败');
      const results = [];
      const seen = new Set();
      const lists = okPages.map(d => d.results || []);
      for (let i = 0; ; i++) {
        let any = false;
        for (const list of lists) {
          if (i < list.length) {
            any = true;
            const d = list[i];
            if (d && d.series_id && !seen.has(d.series_id)) { seen.add(d.series_id); results.push(d); }
          }
        }
        if (!any) break;
      }
      return { results, hasMore: okPages.some(d => !!d.hasMore) };
    }

    // 历史条目是否已看完：总集数来自收藏条目/目录结果的 episode_count；
    // watched_indexes 覆盖全部集数，或最后一集已看到接近片尾，都算看完
    function feedEntryFinished(entry, total) {
      const t = Number(total) || 0;
      if (!entry || t <= 0) return false;
      const watched = Array.isArray(entry.watched_indexes) ? entry.watched_indexes : [];
      if (watched.length >= t) return true;
      const ep = Number(entry.episode_index) || 0;
      const pos = Number(entry.position_sec) || 0;
      const dur = Number(entry.duration_sec) || 0;
      return ep >= t && dur > 0 && pos >= dur - 10;
    }

    function feedTagScore(item) {
      let score = 0;
      for (const tag of item.tags || []) score += feedTaste.profile.get(tag) || 0;
      return score;
    }

    function scoreFeedItem(item) {
      return (feedTaste.inProgressIds.has(String(item.series_id)) ? 10000 : 0) + feedTagScore(item);
    }

    // 纯洗牌（Fisher–Yates）：冷启动没有画像可用时对热门池原样打乱
    function shuffleFeedItems(items) {
      const arr = items.slice();
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      }
      return arr;
    }

    // 加权随机排序（Efraimidis–Spirakis 不放回采样）：key = U^(1/w)，
    // w = 1 + 口味分 + 追一半加分。口味越高的越倾向于靠前，但每次调用顺序都不同；
    // 追一半的得 FEED_IN_PROGRESS_BOOST 加分（仍明显靠前，但不再钉死第一位）；
    // 同权重时退化为均匀洗牌
    function feedShuffleWeight(item) {
      return 1 + Math.max(0, feedTagScore(item))
        + (feedTaste.inProgressIds.has(String(item.series_id)) ? FEED_IN_PROGRESS_BOOST : 0);
    }

    function weightedShuffleFeedItems(items) {
      return items
        .map(item => ({ item, key: Math.pow(Math.random(), 1 / feedShuffleWeight(item)) }))
        .sort((a, b) => b.key - a.key)
        .map(entry => entry.item);
    }

    // 候选池初始化排序（每次启动、每条流只在 initFeed 里发生一次）：
    // 看完的剔除（池子不足 FEED_MIN_POOL 时按原序回补到该数）、其余整池一次加权随机
    // 重排——口味高的与追一半的倾向于靠前，但每次打开顺序不同、首部会变；
    // 冷启动对热门池纯洗牌（不剔除）。
    // 1.2.4 改动：删掉旧口径的追一半硬置顶块（+10000 稳定置顶、绝不参与洗牌，
    // 同一部天天排第一正是 Rui 反馈的 bug）；追一半的改走上面的加权加分。
    function rankFeedCandidates(items) {
      if (!feedTaste.ready) return items;
      if (feedTaste.cold) return shuffleFeedItems(items);
      const kept = [];
      const finished = [];
      for (const item of items) {
        (feedTaste.finishedIds.has(String(item.series_id)) ? finished : kept).push(item);
      }
      for (const item of kept) item.feedScore = scoreFeedItem(item);
      const pool = weightedShuffleFeedItems(kept);
      if (pool.length < FEED_MIN_POOL) pool.push(...finished.slice(0, FEED_MIN_POOL - pool.length));
      return pool;
    }

    // 分页续取的并入：只处理新批次（剔除看完 + 打分 + 批内排序后接到尾部），
    // 已经在流里的滑块（尤其当前及之前的）一个都不重排
    function mergeFeedCandidates(fresh) {
      if (!feedTaste.ready || feedTaste.cold) return fresh;
      const kept = fresh.filter(item => !feedTaste.finishedIds.has(String(item.series_id)));
      for (const item of kept) item.feedScore = scoreFeedItem(item);
      return kept.sort((a, b) => b.feedScore - a.feedScore);
    }

    // 构建口味画像：历史（权重 1）+ 收藏（权重 3）的标签频次。
    // 标签来源：候选池目录结果自带的 tags；不在池里的收藏并发补拉详情 tags（上限 5 部，失败忽略）。
    // 总集数（判定看完）来自收藏条目或目录结果的 episode_count，拿不到就不判看完（宁可放过不误杀），
    // 详情加载后还有 isFeedDetailFinished 用分集全覆盖做兜底剔除。
    async function loadFeedTaste(poolDramas) {
      let history = [];
      let favorites = [];
      try {
        const [h, f] = await Promise.all([
          fetch('/api/history').then(r => r.json()).catch(() => []),
          fetch('/api/favorites').then(r => r.json()).catch(() => [])
        ]);
        history = Array.isArray(h) ? h : [];
        favorites = Array.isArray(f) ? f : [];
      } catch (_) {}
      const poolById = new Map((poolDramas || []).map(d => [String(d.series_id), d]));
      const favById = new Map(favorites.map(f => [String(f.series_id), f]));
      const favDetailTags = new Map(await Promise.all(favorites
        .filter(f => !poolById.has(String(f.series_id)))
        .slice(0, 5)
        .map(f => fetch(`/api/series/${encodeURIComponent(f.series_id)}`)
          .then(r => r.json())
          .then(d => [String(f.series_id), Array.isArray(d?.tags) ? d.tags : []])
          .catch(() => [String(f.series_id), []]))));
      const profile = new Map();
      const addTags = (tags, weight) => {
        for (const tag of tags || []) profile.set(tag, (profile.get(tag) || 0) + weight);
      };
      const finishedIds = new Set();
      const inProgressIds = new Set();
      for (const entry of history) {
        const sid = String(entry.series_id);
        const poolItem = poolById.get(sid);
        const total = Number(favById.get(sid)?.episode_count) || Number(poolItem?.episode_count) || 0;
        if (feedEntryFinished(entry, total)) finishedIds.add(sid);
        else if ((entry.watched_indexes || []).length > 0 || (Number(entry.episode_index) || 0) > 1 || (Number(entry.position_sec) || 0) > 0) inProgressIds.add(sid);
        addTags(poolItem?.tags, 1);
      }
      for (const fav of favorites) {
        const sid = String(fav.series_id);
        addTags(poolById.get(sid)?.tags || favDetailTags.get(sid), 3);
      }
      feedTaste.profile = profile;
      feedTaste.finishedIds = finishedIds;
      feedTaste.inProgressIds = inProgressIds;
      feedTaste.cold = (history.length + favorites.length) < FEED_COLD_MIN;
      feedTaste.ready = true;
      if (!feedTaste.cold) {
        reportClientLog('INFO', `推荐流个性化就绪: 画像标签 ${profile.size} 个、追一半 ${inProgressIds.size} 部、已看完 ${finishedIds.size} 部`);
      }
    }

    // 详情口径的看完判定：saved_progress 的 watched_indexes 覆盖全部分集
    function isFeedDetailFinished(detail) {
      if (!detail || !detail.saved_progress || !Array.isArray(detail.episodes) || detail.episodes.length === 0) return false;
      const watched = new Set((detail.saved_progress.watched_indexes || []).filter(i => Number.isInteger(i) && i > 0));
      if (Number.isInteger(detail.saved_progress.episode_index)) watched.add(detail.saved_progress.episode_index);
      return detail.episodes.every(ep => watched.has(ep.vid_index));
    }

    // 首屏初始化：先预拉多页把候选池做大，构建口味画像后在池上重排
    async function initFeed() {
      if (feedLoading.value) return;
      feedLoading.value = true;
      const request = ++feedRequest;
      try {
        const pool = [];
        const seen = new Set();
        let page = 0;
        let hasMore = true;
        while (page < FEED_INIT_PAGES && hasMore && pool.length < FEED_INIT_POOL) {
          page++;
          let data;
          try {
            data = await feedCatalogPage(page);
          } catch (err) {
            if (pool.length === 0) throw err; // 第一页就失败才算首屏失败；后续页失败保留已拉到的池子，分页会重试
            break;
          }
          if (request !== feedRequest) return;
          for (const d of data.results || []) {
            if (d && d.series_id && !seen.has(d.series_id)) { seen.add(d.series_id); pool.push(d); }
          }
          hasMore = !!data.hasMore;
          feedPage.value = page;
        }
        feedHasMore.value = hasMore;
        await loadFeedTaste(pool);
        if (request !== feedRequest) return;
        feedItems.value = rankFeedCandidates(pool.map(makeFeedItem));
        feedError.value = '';
      } catch (err) {
        if (request !== feedRequest) return;
        console.error('推荐流加载失败:', err);
        if (feedItems.value.length === 0) feedError.value = err.message || '推荐流加载失败，请重试';
      } finally {
        if (request === feedRequest) feedLoading.value = false;
      }
    }

    // 分页续取（滑到靠近末尾时由 activateFeedItem 触发）
    async function loadFeedPage(page) {
      if (feedLoading.value) return;
      feedLoading.value = true;
      const request = ++feedRequest;
      try {
        const data = await feedCatalogPage(page);
        if (request !== feedRequest) return;
        const seen = new Set(feedItems.value.map(i => i.series_id));
        const fresh = [];
        for (const d of data.results || []) {
          if (d && d.series_id && !seen.has(d.series_id)) { seen.add(d.series_id); fresh.push(makeFeedItem(d)); }
        }
        feedItems.value = [...feedItems.value, ...mergeFeedCandidates(fresh)];
        feedPage.value = page;
        feedHasMore.value = !!data.hasMore;
        feedError.value = '';
      } catch (err) {
        if (request !== feedRequest) return;
        console.error('推荐流加载失败:', err);
        if (feedItems.value.length === 0) feedError.value = err.message || '推荐流加载失败，请重试';
      } finally {
        if (request === feedRequest) feedLoading.value = false;
      }
    }

    async function ensureFeedDetail(item) {
      if (!item || item.detail || item.detailLoading) return item?.detail || null;
      item.detailLoading = true;
      try {
        const detail = await fetch(`/api/series/${encodeURIComponent(item.series_id)}`).then(r => r.json());
        if (!detail || !Array.isArray(detail.episodes) || detail.episodes.length === 0) {
          throw new Error(detail?.error || '获取该短剧分集失败');
        }
        item.detail = detail;
        if (detail.social_info?.like_count) item.likeCount = detail.social_info.like_count;
        item.episodes = detail.episodes;
        item.intro = detail.intro || item.description || '';
        item.fav = !!detail.is_favorite;
        const watched = detail.saved_progress?.watched_indexes || [detail.saved_progress?.episode_index];
        watchedMap.value.set(detail.series_id, new Set(watched.filter(index => Number.isInteger(index) && index > 0)));
        // 有观看记录就从上次的集数续播（与剧场 openTheater 的恢复口径一致），否则第 1 集
        let target = detail.episodes[0].vid_index;
        let resume = 0;
        if (detail.saved_progress) {
          const savedEp = Number(detail.saved_progress.episode_index) || 0;
          if (detail.episodes.some(ep => ep.vid_index === savedEp)) {
            target = savedEp;
            resume = Number(detail.saved_progress.position_sec) || 0;
          }
        }
        item.epIndex = target;
        item.resumeSec = resume;
        item.detailFinished = isFeedDetailFinished(detail);
        // 本就有历史记录的剧：续播写入不受「看够两集」门槛限制
        if (detail.saved_progress) feedHistoryArmed.add(String(item.series_id));
        return detail;
      } catch (err) {
        console.error('推荐详情加载失败:', err);
        item.error = '本剧加载失败，下滑可跳过';
        return null;
      } finally {
        item.detailLoading = false;
      }
    }

    // 进度上报与剧场 saveProgressNow 同一接口、同一字段（数据格式不变，正式版可继续读）；
    // 唯一写入口在此收口：未达「看够两集」门槛的剧一律不落盘（划过不记）
    function saveFeedProgress(item) {
      if (!item || !item.detail) return;
      if (!feedHistoryArmed.has(String(item.series_id))) return;
      const video = feedVideoEl(item);
      const ep = item.episodes.find(e => e.vid_index === item.epIndex);
      fetch('/api/progress', {
        keepalive: true,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series_id: item.series_id,
          series_title: item.series_title,
          cover: item.cover,
          episode_index: item.epIndex,
          vid: ep?.vid || '',
          position_sec: video ? (video.currentTime || 0) : item.t || 0,
          duration_sec: video ? (video.duration || 0) : item.d || 0,
          watched_indexes: [...(watchedMap.value.get(item.series_id) || [])]
        })
      }).catch(() => {});
    }

    async function activateFeedItem(index) {
      const item = feedItems.value[index];
      if (!item) return;
      // 相邻滑块一律暂停（只留当前在播）；窗口外滑块的 <video> 已被模板卸载
      for (const [sid, el] of feedVideoEls) {
        if (sid !== item.series_id) { try { el.pause(); } catch (_) {} }
      }
      await ensureFeedDetail(item);
      // 详情坐实已看完（历史里总集数不全、首屏没判出来）→ 直接剔除本滑块，顶上下一部接着播；
      // 只剩这一部时不剔除（回补口径：池子不能空）
      if (item.detailFinished && feedTaste.ready && !feedTaste.cold && feedItems.value.length > 1) {
        feedItems.value = feedItems.value.filter(x => x !== item);
        reportClientLog('INFO', `推荐流剔除已看完: 《${item.series_title}》`);
        const nextIndex = Math.min(index, feedItems.value.length - 1);
        feedIndex.value = nextIndex;
        // 位移式无滚动容器：视觉位置直接瞬时对齐到顶上来的滑块
        feedVisualIndex.value = nextIndex;
        feedTargetIndex.value = nextIndex;
        await activateFeedItem(nextIndex);
        return;
      }
      // 预加载下一部：先把详情拉到（选源 URL 就绪），其滑块 <video preload="auto"> 会自行预取流；
      // 下一部若已看完，再往后多预热一部，保证剔除后顶上来的那部详情已就绪
      const next = feedItems.value[index + 1];
      if (next) {
        ensureFeedDetail(next).then(() => {
          if (next.detailFinished && feedTaste.ready && !feedTaste.cold) {
            const afterNext = feedItems.value[index + 2];
            if (afterNext) ensureFeedDetail(afterNext);
          }
        });
      }
      // 靠近末尾时分页续取（与首页同一接口的下一页）
      if (feedHasMore.value && !feedLoading.value && index >= feedItems.value.length - 3) {
        loadFeedPage(feedPage.value + 1);
      }
      await nextTick();
      const video = feedVideoEl(item);
      if (video && item.detail && !feedAutoplayBlocked(item)) {
        video.muted = isMuted.value;
        video.volume = Number(volume.value);
        video.play().then(() => { item.needsTap = false; }).catch(err => {
          // 自动播放被策略拦截时不静音凑合：叠加层提示点一下画面出声播放
          console.log('推荐自动播放需要用户交互唤醒:', err?.message || err);
          item.needsTap = true;
        });
      }
    }

    function setFeedIndex(index) {
      if (feedItems.value.length === 0) return;
      const clamped = Math.max(0, Math.min(index, feedItems.value.length - 1));
      const prevItem = currentFeedItem.value;
      if (feedActivated && clamped === feedIndex.value) return;
      if (prevItem && feedItems.value[clamped] && prevItem.series_id !== feedItems.value[clamped].series_id) {
        saveFeedProgress(prevItem);
      }
      feedIndex.value = clamped;
      feedTargetIndex.value = clamped; // 落点即目的地（动画状态机与直接落点两条路径在此汇合）
      feedActivated = true;
      const cur = feedItems.value[clamped];
      if (cur) cur.switchedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      activateFeedItem(clamped);
    }

    // 预热：切换动画开始时先把目标（及再下一部）的详情拉好（选源 URL 就绪）；其 <video>
    // 在落点挂载后 preload="auto" 会立即发起流请求预缓冲（直出流即服务端的流会话）。
    // 这里只做数据拉取，不碰播放/暂停/会话停启等重活——那些仍留在落点后的 activateFeedItem 里。
    function preheatFeedItem(index) {
      const item = feedItems.value[index];
      if (item) ensureFeedDetail(item);
      const next = feedItems.value[index + 1];
      if (next) ensureFeedDetail(next);
    }

    function feedNow() {
      return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    }

    function cancelFeedAnimation() {
      feedAnimToken++;
      if (feedAnimRaf && typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(feedAnimRaf); } catch (_) {} }
      feedAnimRaf = 0;
      feedAnimating.value = false;
    }

    // 切换状态机入口：滚轮、↑↓/PageUp/PageDown、连播自动下一部都经这里。
    // 相邻单步 → 走位移动画；多步跳变（或无 rAF 的环境）→ 瞬时落点，不排队、不叠加。
    function feedGoTo(index) {
      if (feedItems.value.length === 0) return;
      const clamped = Math.max(0, Math.min(index, feedItems.value.length - 1));
      // 动画进行中又来新指令：先把当前动画瞬时落点，再按新目标重新判定
      if (feedAnimating.value) finishFeedTransition(feedTargetIndex.value);
      if (clamped === feedIndex.value) { feedVisualIndex.value = feedIndex.value; return; }
      if (Math.abs(clamped - feedIndex.value) !== 1 || typeof requestAnimationFrame !== 'function') {
        feedVisualIndex.value = clamped;
        setFeedIndex(clamped);
        return;
      }
      startFeedTransition(clamped);
    }

    // 单步位移动画：rAF 驱动 feedVisualIndex 从当前整数 easeOutCubic 插值到目标整数，
    // 每帧只改滑块的 transform（合成层），动画期间不变更 feedIndex、不挂载新 <video>。
    function startFeedTransition(target) {
      const from = feedIndex.value;
      feedTargetIndex.value = target;
      feedAnimating.value = true;
      // 动画开始即预热目标与再下一部（只拉详情数据；挂载/起播仍在落点激活时）
      preheatFeedItem(target);
      const token = ++feedAnimToken;
      const startAt = feedNow();
      const step = (ts) => {
        if (token !== feedAnimToken) return;
        const now = typeof ts === 'number' ? ts : feedNow();
        let p = (now - startAt) / FEED_ANIM_MS;
        if (p >= 1) { finishFeedTransition(target); return; }
        if (p < 0) p = 0;
        const eased = 1 - Math.pow(1 - p, 3); // easeOutCubic：起步快、落点稳
        feedVisualIndex.value = from + (target - from) * eased;
        feedAnimRaf = requestAnimationFrame(step);
      };
      feedAnimRaf = requestAnimationFrame(step);
    }

    // 动画落点：视觉位置精确对齐整数，随后才走既有落点激活（存进度、挂载、起播、分页）
    function finishFeedTransition(target) {
      cancelFeedAnimation();
      feedVisualIndex.value = target;
      setFeedIndex(target);
    }

    // 滚轮 / 触控板（触控板手势在系统层就是连续小 deltaY 的 wheel 事件，同一条路径）：
    // deltaY 累积过阈值触发一次单步切换；动画期间丢弃输入（锁定，防连滚跳多页）；
    // 停手 160ms 后累积清零，半截手势不跨次拼凑。deltaY>0（向下滚）→ 下一部。
    function onFeedWheel(event) {
      if (viewMode.value !== 'feed' || feedItems.value.length === 0) return;
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (feedAnimating.value) { feedWheelAccum = 0; return; }
      let dy = Number(event?.deltaY) || 0;
      const mode = Number(event?.deltaMode) || 0;
      if (mode === 1) dy *= 16; // 行模式换算到像素量级
      else if (mode === 2) dy *= 600; // 页模式
      feedWheelAccum += dy;
      if (feedWheelDecayTimer) clearTimeout(feedWheelDecayTimer);
      feedWheelDecayTimer = setTimeout(() => { feedWheelDecayTimer = null; feedWheelAccum = 0; }, 160);
      if (Math.abs(feedWheelAccum) < FEED_WHEEL_THRESHOLD) return;
      const dir = feedWheelAccum > 0 ? 1 : -1;
      feedWheelAccum = 0;
      feedGoTo(feedIndex.value + dir);
    }

    // 进入某个推荐流（kind 省略 = 当前流）。同流重入沿用原口径：池子在就续上次落点；
    // 切到另一个流：当前流整池缓存、落点重置到新流第一部并起播（新流有缓存池复用
    // 缓存、没有就现拉）。两个流的分页计数都在各自池子里，互不串扰。
    async function enterFeed(kind) {
      const target = (kind && FEED_KIND_DEFS[kind]) ? kind : feedKind.value;
      if (viewMode.value === 'feed' && target === feedKind.value) return;
      const switching = target !== feedKind.value;
      if (switching) {
        // 离开当前已加载的流：存进度、停播、整池缓存（不在推荐视图里时同样安全）
        const item = currentFeedItem.value;
        if (item) saveFeedProgress(item);
        stopAllFeedVideos();
        feedPools[feedKind.value] = { items: feedItems.value, page: feedPage.value, hasMore: feedHasMore.value };
      }
      if (viewMode.value !== 'feed') leaveTheater(); // 若在剧场中，先按剧场口径保存进度并停播
      feedKind.value = target;
      viewMode.value = 'feed';
      reportClientLog('INFO', `进入${FEED_KIND_DEFS[target].label}（竖屏推荐流）`);
      feedRequest++; // 作废旧流在飞的拉取，避免串池
      cancelFeedAnimation();
      const cached = switching ? feedPools[target] : null;
      if (cached && cached.items.length) {
        feedItems.value = cached.items;
        feedPage.value = cached.page;
        feedHasMore.value = cached.hasMore;
        feedError.value = '';
        feedIndex.value = 0; // 切流落点重置到第一部
      } else if (switching || feedItems.value.length === 0) {
        feedItems.value = [];
        feedPage.value = 0;
        feedHasMore.value = false;
        feedIndex.value = 0;
        await initFeed();
      }
      await nextTick();
      cancelFeedAnimation();
      feedVisualIndex.value = feedIndex.value;
      feedTargetIndex.value = feedIndex.value;
      feedActivated = false;
      setFeedIndex(feedIndex.value);
      // test7：帧背景采样器退役（Rui 口径：横屏 cover 无留白、竖屏纯色底不填充），不再启动
    }

    function exitFeed() {
      cancelFeedAnimation();
      stopFeedBgSampler();
      const item = currentFeedItem.value;
      if (item) saveFeedProgress(item);
      feedPools[feedKind.value] = { items: feedItems.value, page: feedPage.value, hasMore: feedHasMore.value };
      stopAllFeedVideos();
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      viewMode.value = 'catalog';
    }

    // 推荐全屏：与剧场 toggleFullscreen 同一套 HTML5 全屏 API（Electron 下即窗口全屏）
    function toggleFeedFullscreen() {
      if (typeof document === 'undefined') return;
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
        return;
      }
      const target = feedViewEl.value || document.documentElement;
      if (target && typeof target.requestFullscreen === 'function') {
        target.requestFullscreen().catch(err => notify('全屏模式调用失败: ' + (err?.message || err)));
      }
    }

    // 单击播放/暂停、双击切换全屏（与剧场 handleVideoClick 同款 250ms 消抖）
    function onFeedVideoClick(item) {
      if (feedClickTimer) {
        clearTimeout(feedClickTimer);
        feedClickTimer = null;
        toggleFeedFullscreen();
      } else {
        feedClickTimer = setTimeout(() => {
          feedClickTimer = null;
          toggleFeedPlay(item);
        }, 250);
      }
    }

    // 切换时序证据：流请求发起 / 起播相对滑落点的时间差（服务端日志可查）
    function onFeedLoadStart(item) {
      if (!item || !item.switchedAt) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      reportClientLog('INFO', `推荐切换时序: 《${item.series_title}》 流请求发起 +${Math.round(now - item.switchedAt)}ms`);
    }

    // 离开推荐（切去剧场/目录等）时统一停播并落盘当前进度
    watch(viewMode, (mode, prev) => {
      if (prev === 'feed' && mode !== 'feed') {
        stopFeedBgSampler();
        const item = currentFeedItem.value;
        if (item) saveFeedProgress(item);
        stopAllFeedVideos();
      }
    });

    // 全部在挂的推荐 <video> 元素（按元素本身记账）：离开推荐时的停播清扫按这份名单走。
    // 不能只按 series_id 映射表清扫——映射一剧只存一个元素，窗口重挂/同剧重入时
    // 卸载回调按 id 回查会暂停到同剧的新元素、把脱离文档的旧元素漏掉，
    // 旧元素无人再能暂停，就是 1.2.1「暂停也有声、看别的剧也有声」的幽灵声音。
    const feedLiveEls = new Set();

    // 推荐流自动起播的统一闸门：用户手动暂停过的剧（userPaused 锁存）、已离开推荐
    // 视图、或已不是当前剧，一律不许任何异步路径（兜底/静默重试/重挂载/连播）再把它
    // play() 起来。被闸门拦下的当前剧点亮「点击播放」提示，用户点一下即解（toggleFeedPlay）。
    function feedAutoplayBlocked(item) {
      if (viewMode.value !== 'feed' || item !== currentFeedItem.value) return true;
      if (item.userPaused) { item.needsTap = true; return true; }
      return false;
    }

    function registerFeedVideo(item, el) {
      if (!item || !el) return;
      feedLiveEls.add(el);
      // 同一元素重复注册（ref 重入）：什么都不做——尤其不许再 play()，
      // 否则用户刚按下的暂停会被这里撤销（test2 「不能暂停」的真因）
      if (feedVideoEls.get(item.series_id) === el) return;
      feedVideoEls.set(item.series_id, el);
      if (el.readyState >= 1) layoutFeedVideo(item); // 元数据已就绪（重挂载）：立即按画面矩形布局
      if (item.detail && el.paused && !feedAutoplayBlocked(item)) {
        el.play().catch(() => { item.needsTap = true; });
      }
    }

    // 卸载停的必须是闭包带来的那个元素本身：暂停它、从在挂名单摘除；
    // 映射表里若已换成同剧的新元素，不许误停新元素、也不许停新元素在用的转码会话。
    function unregisterFeedVideo(item, el) {
      if (!item) return;
      if (el) {
        try { el.pause(); } catch (_) {}
        feedLiveEls.delete(el);
        if (feedVideoEls.get(item.series_id) === el) feedVideoEls.delete(item.series_id);
        else if (feedVideoEls.has(item.series_id)) return; // 同剧已有新元素接班
      }
      if (item.bvcSession) { try { item.bvcSession.stop(); } catch (_) {} item.bvcSession = null; item.bvcFallback = null; }
    }

    // 离开推荐（切视图/切流/进剧场）统一停播：按在挂名单逐个暂停并摘除流地址——
    // 元素就算被别处引用、脱离了文档，也不会再有声音漏出去。
    function stopAllFeedVideos() {
      const els = new Set([...feedLiveEls, ...feedVideoEls.values()]);
      for (const el of els) {
        try { el.pause(); } catch (_) {}
        try { el.removeAttribute('src'); el.load(); } catch (_) {}
      }
      for (const item of feedItems.value) {
        if (item.bvcSession) { try { item.bvcSession.stop(); } catch (_) {} item.bvcSession = null; item.bvcFallback = null; }
      }
    }

    function onFeedPlay(item) {
      item.playing = true;
      item.needsTap = false;
      item.reloading = false;
      item.frameShown = true; // 首帧已出：封面占位淡出
      const set = watchedMap.value.get(item.series_id) || new Set();
      set.add(item.epIndex);
      watchedMap.value.set(item.series_id, set);
      // 「看够两集」门槛记账：按剧累计本次打开内起播过的不同集号（同集重播不凑数，
      // 跨次落地、连播/手点都算）；达标即放行并落一条起步记录，之后照常持续更新
      const sid = String(item.series_id);
      const played = feedPlayedEps.get(sid) || new Set();
      played.add(item.epIndex);
      feedPlayedEps.set(sid, played);
      if (played.size >= FEED_HISTORY_MIN_EPISODES && !feedHistoryArmed.has(sid)) {
        feedHistoryArmed.add(sid);
        reportClientLog('INFO', `推荐流看够 ${FEED_HISTORY_MIN_EPISODES} 集，开始记录历史: 《${item.series_title}》`);
        saveFeedProgress(item);
      }
      if (item === currentFeedItem.value) {
        reportClientLog('INFO', `推荐起播: 《${item.series_title}》 第 ${item.epIndex} 集（HEVC 预检仅参考；默认直出，失败按集兜底）`);
        if (item.switchedAt) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          reportClientLog('INFO', `推荐切换时序: 《${item.series_title}》 起播 +${Math.round(now - item.switchedAt)}ms（滑落点→起播）`);
          item.switchedAt = 0;
        }
      }
    }

    function onFeedPause(item) {
      item.playing = false;
      saveFeedProgress(item);
    }

    function onFeedLoadedMetadata(item, event) {
      const video = event?.target;
      if (!video) return;
      layoutFeedVideo(item); // test6：元数据到位 → 视频元素缩到画面矩形（带子脱离视频元素）
      item.d = video.duration || 0;
      video.volume = Number(volume.value);
      video.muted = isMuted.value;
      if (item.resumeSec > 0 && item.resumeSec < (video.duration || 0)) {
        try { video.currentTime = item.resumeSec; } catch (_) {}
      }
      item.resumeSec = 0;
    }

    function onFeedTimeUpdate(item, event) {
      const video = event?.target;
      if (!video) return;
      item.t = video.currentTime || 0;
      if (video.duration) item.d = video.duration;
    }

    function onFeedCanPlay(item, event) {
      const video = event?.target;
      if (!video) return;
      item.retryCount = 0;
      item.reloading = false;
      if (video.videoWidth > 0 && video.videoHeight > 0) item.frameShown = true;
      // 与剧场 checkVideoDimensionsFallback 同口径：有声音/时长但画面 0x0 = HEVC 解不出 → 本集切 hevc=0
      if (video.videoWidth === 0 && video.videoHeight === 0 && Number(video.duration) > 0) {
        engageFeedHevcFallback(item, '检测到视频画面尺寸为 0x0，当前环境可能不支持 HEVC 解码');
      }
    }

    // 与剧场 engageHevcFallback 同口径：只给这一集切兼容片源，并预转码下一集
    function engageFeedHevcFallback(item, reason) {
      const ep = item.episodes.find(e => e.vid_index === item.epIndex);
      const vid = ep?.vid || '';
      if (!vid || hevcFallbackVids.has(vid) || item.fallbackTriggered) return;
      item.fallbackTriggered = true;
      resetFeedFrameBg(item); // 换兼容片源后捕获特性可能完全不同：帧背景重新采样
      if (reason) reportClientLog('WARN', `${reason}，推荐本集已自动切换至兼容片源（hevc=0）: 《${item.series_title}》 第 ${item.epIndex} 集`);
      addHevcFallbackVid(vid); // URL 随 hevcFallbackTick 重算为 hevc=0，<video> 自动换源
      const next = item.episodes.find(e => e.vid_index === item.epIndex + 1);
      if (next?.vid) fetch(`/api/prefetch/${encodeURIComponent(next.vid)}?full=1&hevc=0`, { method: 'POST' }).catch(() => {});
      nextTick(() => {
        const video = feedVideoEl(item);
        if (video && !feedAutoplayBlocked(item)) video.play().catch(() => {});
      });
    }

    function advanceFeedEpisode(item) {
      const next = item.episodes.find(e => e.vid_index === item.epIndex + 1);
      if (!next) return false;
      saveFeedProgress(item);
      item.epIndex = next.vid_index;
      item.t = 0;
      item.retryCount = 0;
      item.retryToken++;
      item.reloading = false;
      item.fallbackTriggered = false;
      item.error = '';
      item.resumeSec = 0;
      resetFeedFrameBg(item); // 新一集新流：帧背景重新采样
      reportClientLog('INFO', `推荐连播: 《${item.series_title}》 自动进入第 ${next.vid_index} 集`);
      nextTick(() => {
        const video = feedVideoEl(item);
        if (video && !feedAutoplayBlocked(item)) video.play().catch(() => { item.needsTap = true; });
      });
      return true;
    }

    function onFeedEnded(item) {
      item.playing = false;
      if (advanceFeedEpisode(item)) return;
      // 本剧已播完：自动滑到下一部推荐剧
      if (item === currentFeedItem.value && feedIndex.value < feedItems.value.length - 1) {
        feedGoTo(feedIndex.value + 1);
      }
    }

    // 与剧场 onVideoError 同一套策略，按滑块独立执行：code=3 按集兜底、0x0 按集兜底、
    // code=4 探测 BYTEVC2_PROGRESSIVE 走 Bytevc2Stream 渐进播放；
    // 以上路径都走完仍失败（终局失败）统一进 handleFeedTerminalFailure：先静默重试 2 次再出错误卡
    async function onFeedVideoError(item, event) {
      const video = event?.target || feedVideoEl(item);
      if (!video) return;
      if (item.bvcSession && item.bvcFallback) { item.bvcFallback(); return; }
      const code = video.error?.code;
      if (item.bvcFallbackActive) {
        handleFeedTerminalFailure(item, 'ByteVC2 视频转换或播放失败，下滑跳过或点画面重试', 'ByteVC2 buffered');
        return;
      }
      if (code === 3) {
        const ep = item.episodes.find(e => e.vid_index === item.epIndex);
        if (ep?.vid && !hevcFallbackVids.has(ep.vid) && !item.fallbackTriggered) {
          engageFeedHevcFallback(item, '视频解码失败（code=3），判定本集片源编码与当前环境不兼容');
          return;
        }
        handleFeedTerminalFailure(item, '视频解码失败，下滑跳过或点画面重试', '解码失败 code=3（按集兜底后）');
        return;
      }
      if (code === 4) {
        const streamUrl = feedStreamUrl(item);
        if (!streamUrl) { handleFeedTerminalFailure(item, '视频源加载异常，下滑跳过或点画面重试', '无流地址'); return; }
        try {
          const probeRes = await fetch(streamUrl, { method: 'GET', headers: { Range: 'bytes=0-0' } });
          if (!probeRes.ok) {
            const errData = await probeRes.json().catch(() => null);
            if (errData?.code === 'BYTEVC2_PROGRESSIVE' && window.Bytevc2Stream?.supported() && Number(errData.duration) > 0) {
              item.error = '';
              const progressiveUrl = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=stream');
              try { item.bvcSession?.stop(); } catch (_) {}
              item.bvcFallback = () => {
                reportClientLog('WARN', '推荐 ByteVC2 分片播放失败，回退至完整转换');
                resetFeedFrameBg(item); // 回退成完整转换流：帧背景重新采样
                item.resumeSec = video.currentTime || 0;
                try { item.bvcSession?.stop(); } catch (_) {}
                item.bvcSession = null;
                item.bvcFallbackActive = true;
                video.src = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=buffered');
                video.load();
                if (!feedAutoplayBlocked(item)) video.play().catch(() => {});
              };
              try {
                item.bvcSession = window.Bytevc2Stream.start(video, progressiveUrl, Number(errData.duration), item.bvcFallback);
              } catch (_) { item.bvcFallback(); return; }
              if (!feedAutoplayBlocked(item)) video.play().catch(() => {});
              return;
            }
            if (errData?.code === 'EMPTY_RESPONSE') { handleFeedTerminalFailure(item, '上游返回空响应（设备鉴权受限），可到菜单里生成新的设备ID后重试', '服务端空响应 EMPTY_RESPONSE'); return; }
            if (errData?.code === 'UNSUPPORTED_HEVC') { handleFeedTerminalFailure(item, errData.error || '当前设备不支持 HEVC 解码，且本集暂无兼容片源', 'UNSUPPORTED_HEVC'); return; }
            if (errData?.error) { handleFeedTerminalFailure(item, `${errData.error}；下滑跳过或点画面重试`, '上游错误'); return; }
          }
        } catch (_) { /* 探测失败按瞬时错误走自动重试 */ }
        handleFeedTerminalFailure(item, '视频源加载或格式异常，下滑跳过或点画面重试', '直出 code=4');
        return;
      }
      if (code === 2) { handleFeedTerminalFailure(item, '视频流读取中断（网络或取流异常），点画面重试', '网络 code=2'); return; }
      handleFeedTerminalFailure(item, '视频加载失败，下滑跳过或点画面重试', '未知错误');
    }

    // 重建本滑块的流（停 ByteVC2 会话、refreshTick++ 让 URL 重算、video 重新 load）；
    // 不动 retryCount / error —— 计数与错误卡由调用方（静默重试/手动重试）决定
    function reloadFeedStream(item) {
      if (item.bvcSession) { try { item.bvcSession.stop(); } catch (_) {} item.bvcSession = null; item.bvcFallback = null; }
      item.bvcFallbackActive = false;
      resetFeedFrameBg(item); // 流重建：帧背景重新采样（捕获特性跟流走）
      item.frameShown = false; // 重新加载：封面占位先回来，避免黑屏等待
      item.refreshTick++;
      nextTick(() => {
        const video = feedVideoEl(item);
        if (video) { video.load(); if (!feedAutoplayBlocked(item)) video.play().catch(() => {}); }
      });
    }

    // 终局失败统一入口：先静默重试整集 FEED_SILENT_RETRIES 次（间隔约 1 秒、重建流地址，
    // 界面只显示加载中/封面占位，不出错误卡）——偶发加载失败在这一层就被救回；
    // 静默重试也失败才落错误卡（保留手动「重试本集」）。失败详情（剧 id、vid、路径）写日志备查。
    function handleFeedTerminalFailure(item, message, pathLabel) {
      const ep = item.episodes.find(e => e.vid_index === item.epIndex);
      const vid = ep?.vid || '';
      if (item.retryCount < FEED_SILENT_RETRIES) {
        item.retryCount++;
        item.reloading = true;
        item.error = '';
        item.frameShown = false;
        const token = ++item.retryToken;
        reportClientLog('WARN', `推荐加载失败，静默重试 (${item.retryCount}/${FEED_SILENT_RETRIES}): 《${item.series_title}》 第 ${item.epIndex} 集 series_id=${item.series_id} vid=${vid} 路径=${pathLabel} 原因=${message}`);
        setTimeout(() => {
          if (item.retryToken !== token || viewMode.value !== 'feed') return;
          item.reloading = false;
          reloadFeedStream(item);
        }, 1000);
        return;
      }
      item.reloading = false;
      reportClientLog('ERROR', `推荐加载最终失败: 《${item.series_title}》 第 ${item.epIndex} 集 series_id=${item.series_id} vid=${vid} 路径=${pathLabel} 原因=${message}`);
      item.error = message;
    }

    // 错误卡上的手动重试：作废待执行的静默重试、计数清零后重建流；
    // 详情本身没拉到的，重拉详情（拉到后当前滑块直接起播）
    function retryFeedItem(item) {
      item.retryToken++;
      item.reloading = false;
      item.error = '';
      item.retryCount = 0;
      if (!item.detail) {
        ensureFeedDetail(item).then(() => {
          if (item.detail && item === currentFeedItem.value) {
            nextTick(() => {
              const video = feedVideoEl(item);
              if (video && !feedAutoplayBlocked(item)) video.play().catch(() => { item.needsTap = true; });
            });
          }
        });
        return;
      }
      reloadFeedStream(item);
    }

    // 收藏与剧场 toggleFavCurrent 同一接口；剧目若正在剧场打开，收藏态同步过去
    async function toggleFeedFav(item) {
      if (!item) return;
      try {
        const res = await fetch('/api/favorites/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: item.series_id,
            series_title: item.series_title,
            cover: item.cover,
            episode_count: item.detail?.total || item.episode_count || item.episodes.length
          })
        }).then(r => r.json());
        if (res.error) throw new Error(res.error);
        item.fav = !!res.is_favorite;
        if (activeSeries.value?.series_id === item.series_id) isFavorited.value = item.fav;
      } catch (err) {
        console.error('推荐收藏切换失败:', err);
        notify('收藏保存失败，请稍后重试');
      }
    }

    function openTheaterFromFeed(item) {
      if (!item) return;
      saveFeedProgress(item);
      openTheater({
        series_id: item.series_id,
        series_title: item.series_title,
        cover: item.cover,
        description: item.description,
        tags: item.tags
      });
    }

    function toggleFeedPlay(item) {
      const video = feedVideoEl(item);
      if (!video) return;
      if (item.error) { retryFeedItem(item); return; }
      if (video.paused) {
        item.userPaused = false; // 用户亲手继续：解除自动起播闸门的锁存
        video.play().catch(() => {});
        item.needsTap = false;
        flashFeedIcon('play');
      } else {
        item.userPaused = true; // 用户亲手暂停：锁存，任何异步路径都不许再自动起播本剧
        video.pause();
        flashFeedIcon('pause');
      }
    }

    function feedProgressPercent(item) {
      if (!item || !item.d) return 0;
      return Math.min(100, Math.max(0, (item.t / item.d) * 100));
    }

    // ================= 辅助工具方法 =================

    function formatTime(seconds) {
      const s = Math.floor(seconds || 0);
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }

    function markWatched(index) {
      if (!activeSeries.value) return;
      const sid = activeSeries.value.series_id;
      if (!watchedMap.value.has(sid)) {
        watchedMap.value.set(sid, new Set());
      }
      watchedMap.value.get(sid).add(index);
    }

    function isEpisodeWatched(index) {
      if (!activeSeries.value) return false;
      const set = watchedMap.value.get(activeSeries.value.series_id);
      return set ? set.has(index) : false;
    }

    function saveProgressNow() {
      if (!activeSeries.value || !progressReady || viewMode.value !== 'theater') return;
      const curEp = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value);
      fetch('/api/progress', {
        keepalive: true,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series_id: activeSeries.value.series_id,
          series_title: activeSeries.value.series_title,
          cover: activeSeries.value.cover,
          episode_index: activeEpisodeIndex.value,
          vid: curEp?.vid || '',
          position_sec: currentTime.value,
          duration_sec: duration.value,
          watched_indexes: [...(watchedMap.value.get(activeSeries.value.series_id) || [])]
        })
      }).then(response => { if (!response.ok) throw new Error('保存失败'); }).catch(() => notify('观看进度保存失败，请检查数据目录是否可写'));
    }

    function onImageError(e) {
      e.target.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400"><rect fill="%23222" width="100%" height="100%"/><text fill="%23777" font-size="20" font-family="sans-serif" x="50%" y="50%" text-anchor="middle">暂无封面</text></svg>';
    }

    // ================= 键盘快捷键监听与焦点管理 =================

    function keepPlayerFocus() {
      if (viewMode.value !== 'theater') return;
      const container = document.querySelector?.('.player-container');
      if (container && document.activeElement !== container) {
        container.focus?.({ preventScroll: true });
      }
    }

    function isTextEditingTarget(target) {
      if (!target) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(target.type)) return true;
      return false;
    }

    function handleKeyDown(e) {
      if (isTextEditingTarget(e.target)) return;
      if (e.target?.tagName === 'SELECT') return;

      if ((e.code === 'Escape' || e.key === 'Escape') && showSpeedMenu.value) { showSpeedMenu.value = false; e.preventDefault(); return; }
      if (e.code === 'Escape' || e.key === 'Escape') {
        if (showAppMenu.value) {
          e.preventDefault();
          closeAppMenu();
          return;
        }
        if (showShortcutsModal.value) {
          e.preventDefault();
          closeShortcutsModal();
          return;
        }
        if (showDiagnosticsModal.value) {
          e.preventDefault();
          closeDiagnosticsModal();
          return;
        }
        if (showNavSettingsModal.value) {
          e.preventDefault();
          closeNavSettingsModal();
          return;
        }
        if (showAboutModal.value) {
          e.preventDefault();
          closeAboutModal();
          return;
        }
        if (showDramaDetailModal.value) {
          e.preventDefault();
          closeDramaDetail();
          return;
        }
        if (showSeasonsModal.value) {
          e.preventDefault();
          closeSeasonsModal();
          return;
        }
        if (activeActor.value) {
          e.preventDefault();
          closeActorDetail();
          return;
        }
      }

      if (viewMode.value === 'feed') {
        // 推荐模式：↑↓/PageUp/PageDown 换剧（与剧场的上下集语义分开），空格暂停/继续，
        // F/双击 全屏，Esc 先退全屏、再按 Esc 才退出推荐
        if (e.code === 'ArrowDown' || e.code === 'PageDown' || e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          e.target?.blur?.();
          feedGoTo(feedIndex.value + 1);
        } else if (e.code === 'ArrowUp' || e.code === 'PageUp' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          e.target?.blur?.();
          feedGoTo(feedIndex.value - 1);
        } else if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          const item = currentFeedItem.value;
          if (item) toggleFeedPlay(item);
        } else if (e.key?.toLowerCase() === 'f') {
          e.preventDefault();
          e.target?.blur?.();
          toggleFeedFullscreen();
        } else if (e.code === 'Escape' || e.key === 'Escape') {
          e.preventDefault();
          if (document.fullscreenElement) { document.exitFullscreen().catch(console.error); return; }
          if (Date.now() - fullscreenExitAt < 300) return;
          exitFeed();
        }
        return;
      }

      if (viewMode.value === 'theater') {
        resetControlsTimer();
        const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar' || e.key?.toLowerCase() === 'k';
        if (isSpace) {
          e.preventDefault();
          e.target?.blur?.();
          togglePlay();
          showOSD(videoEl.value?.paused ? '已暂停' : '继续播放');
        } else if (e.code === 'ArrowUp' || e.code === 'PageUp' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          e.target?.blur?.();
          playPrevEpisode();
        } else if (e.code === 'ArrowDown' || e.code === 'PageDown' || e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          e.target?.blur?.();
          playNextEpisode();
        } else if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') {
          e.preventDefault();
          if (videoEl.value) videoEl.value.currentTime = Math.max(0, videoEl.value.currentTime - 5);
          showOSD('快退 5 秒');
        } else if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
          e.preventDefault();
          if (videoEl.value) videoEl.value.currentTime = Math.min(duration.value, videoEl.value.currentTime + 5);
          showOSD('快进 5 秒');
        } else if (e.key?.toLowerCase() === 'm') {
          e.preventDefault();
          toggleMute();
          showOSD(isMuted.value ? '静音' : '开启声音');
        } else if (e.key?.toLowerCase() === 'j') {
          e.preventDefault();
          e.target?.blur?.();
          sidebarOpen.value = !sidebarOpen.value;
          showOSD(sidebarOpen.value ? '显示选集侧栏' : '隐藏选集侧栏');
        } else if (e.key?.toLowerCase() === 'f') {
          e.preventDefault();
          e.target?.blur?.();
          toggleFullscreen();
        } else if (e.key?.toLowerCase() === 'p') {
          e.preventDefault();
          e.target?.blur?.();
          togglePictureInPicture();
        } else if (e.key?.toLowerCase() === 'l') {
          e.preventDefault();
          e.target?.blur?.();
          toggleLightsOff();
        } else if (e.code === 'Escape' || e.key === 'Escape') {
          if (document.fullscreenElement) { document.exitFullscreen().catch(console.error); return; }
          // 关灯时 Esc 先开灯，不直接退出剧场
          if (lightsOff.value) { toggleLightsOff(false); return; }
          if (windowControl.value.smallWindow) { applyWindowAction('restore'); return; }
          if (Date.now() - fullscreenExitAt < 300) return;
          closeTheater();
        }
      }
    }

    function handleGlobalPointerDown(e) {
      if (showDanmakuSettings.value && !e.target?.closest?.('.danmaku-control')) showDanmakuSettings.value = false;
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
    }

    function handleGlobalFocusIn(e) {
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      // 避免控制按钮、全屏按钮、选集方块或滑块截留焦点，保持焦点常驻在播放器主体上
      if (e.target?.tagName === 'BUTTON' || (e.target?.tagName === 'INPUT' && e.target.type === 'range') || e.target?.tagName === 'SELECT') {
        e.target.blur?.();
        keepPlayerFocus();
      }
    }

    function handleGlobalClick(e) {
      if (showSpeedMenu.value && !e.target?.closest?.('.speed-selector')) showSpeedMenu.value = false;
      if (showAppMenu.value && !e.target?.closest?.('.header-menu-container')) {
        showAppMenu.value = false;
      }
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
      keepPlayerFocus();
    }

    onMounted(() => {
      fetchDeviceInfo();
      // test6：版本号启动即拉——此前只在打开「关于」时才拉，推荐页的帧背景诊断行
      // （按 test 版判断显隐）因此永远等不到版本号、永不渲染
      fetch('/api/system/version').then(res => (res.ok ? res.json() : null)).then(data => {
        if (data && typeof data.version === 'string') appVersion.value = data.version;
      }).catch(() => {});
      loadPreferences();
      loadSearchHistory();
      loadCatalog();
      checkForUpdate();
      checkLastUpdateResult();
      // 1.2.0-test2：打开软件直接进推荐——挂载落定后自动切过去并起播第一部，不用再点导航。
      // 1.2.0-test5：默认流是排第一的「漫剧推荐」（feedKind 初值 comic），enterFeed() 无参即进当前流。
      // 延后一拍（setTimeout）等首帧渲染就绪；单测 harness 的存根计时器不会触发这条自动路径。
      setTimeout(() => {
        if (viewMode.value === 'feed') return;
        // 漫剧推荐被隐藏时启动落到第一个可见入口，不强行进入已隐藏的推荐流
        if (isNavEntryVisible('feed-comic')) enterFeed().catch(() => {});
        else goToFirstVisibleNavEntry();
      }, 30);
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('click', handleGlobalClick);
      window.addEventListener('mousemove', handleWindowMouseMove);
      document.addEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.addEventListener?.('focusin', handleGlobalFocusIn);
      window.addEventListener('pagehide', saveProgressNow);
      window.addEventListener('pagehide', () => {
        if (viewMode.value === 'feed') {
          const item = currentFeedItem.value;
          if (item) saveFeedProgress(item);
        }
      });
      document.addEventListener?.('fullscreenchange', fullscreenChanged);
      if (navigator.mediaSession) {
        const actions = { play: () => videoEl.value?.play(), pause: () => videoEl.value?.pause(), previoustrack: playPrevEpisode, nexttrack: playNextEpisode };
        for (const [name, handler] of Object.entries(actions)) {
          try { navigator.mediaSession.setActionHandler(name, handler); } catch (_) {}
        }
      }
      // 定时每 4 秒静默上报进度
      progressTimer = setInterval(() => {
        if (viewMode.value === 'theater' && isPlaying.value) {
          saveProgressNow();
        } else if (viewMode.value === 'feed') {
          const item = currentFeedItem.value;
          if (item && item.playing) saveFeedProgress(item);
        }
      }, 4000);
    });

    onUnmounted(() => {
      bytevc2Session?.stop();
      stopDanmakuAnimation();
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('mousemove', handleWindowMouseMove);
      document.removeEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.removeEventListener?.('focusin', handleGlobalFocusIn);
      window.removeEventListener('pagehide', saveProgressNow);
      document.removeEventListener?.('fullscreenchange', fullscreenChanged);
      clearTimeout(toastTimer); clearTimeout(osdTimer);
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      if (navigator.mediaSession) for (const name of ['play', 'pause', 'previoustrack', 'nexttrack']) {
        try { navigator.mediaSession.setActionHandler(name, null); } catch (_) {}
      }
      if (progressTimer) clearInterval(progressTimer);
    });

    return {
      savePreferences, danmakuEnabled, showDanmakuSettings, danmakuRows, danmakuOpacity, danmakuSpeed, danmakuLikesPriority, toggleLikesPriority, prioritizeDanmakuItems, estimateDanmakuWidth, calculateRequiredGap, danmakuStatus, danmakuLayer, danmakuColor, toggleDanmaku, loadDanmaku, parseDanmakuText, danmakuDisplayText,
      NAV_ENTRIES, navHiddenEntries, visibleNavEntries, isNavEntryVisible, normalizeNavHidden, toggleNavEntry, resetNavEntries, showNavSettingsModal, openNavSettingsModal, closeNavSettingsModal, lightsOff, toggleLightsOff,
      toastText, osdMessage, sidebarOpen, isScrubbing, previewTime, previewPercent, showPreview,
      isFullscreen, isControlsHidden, resetControlsTimer, clearControlsTimer, setControlsHidden, handleWindowMouseMove,
      previewSeek, seekFromSlider, startScrubbing, finishScrubbing,
      viewMode,
      currentTab,
      searchKeyword, searchHistory, showSearchHistory, updateSearchHistory, selectSearchHistory, onSearchFocusOut,
      hotTags,
      currentDramas,
      currentPage,
      rankMode,
      setRankMode,
      loadingCatalog,
      hasMore,
      videoEl,
      activeSeries,
      activeEpisodes,
      activeEpisodeIndex,
      isFavorited,
      isPlaying,
      isBuffering,
      videoErrorMessage,
      currentTime,
      duration,
      bufferedPercent,
      playedPercent,
      playbackRate, showSpeedMenu, selectSpeed,
      volume,
      isMuted,
      videoResolution, resolutionText, resolutionTitle, hevcSupported,
      currentGroup,
      currentStreamUrl,
      episodeGroups,
      currentGroupEpisodes,
      loadCatalog,
      handleSearch,
      quickSearch,
      switchTab,
      changePage,
      goHome,
      openTheater,
      closeTheater,
      feedItems,
      feedIndex,
      feedLoading,
      feedError,
      feedHasMore,
      feedStageEl,
      feedViewEl,
      feedVisualIndex,
      feedTargetIndex,
      feedAnimating,
      feedSlideStyle,
      onFeedWheel,
      currentFeedItem,
      enterFeed,
      exitFeed,
      initFeed,
      loadFeedPage,
      preheatFeedItem,
      toggleFeedFullscreen,
      onFeedVideoClick,
      onFeedLoadStart,
      ensureFeedDetail,
      setFeedIndex,
      feedGoTo,
      isFeedSlot,
      feedStreamUrl,
      registerFeedVideo,
      feedVideoRefFor,
      feedFlash,
      feedBgSrc,
      onFeedBgError,
      feedKind,
      feedKindLabel,
      feedCanvasRefFor,
      drawFeedFrameBg,
      tickFeedFrameBg,
      resetFeedFrameBg,
      layoutFeedVideo,
      feedDiagVisible,
      feedDiagText,
      onFeedPlay,
      onFeedPause,
      onFeedLoadedMetadata,
      onFeedTimeUpdate,
      onFeedCanPlay,
      onFeedEnded,
      onFeedVideoError,
      advanceFeedEpisode,
      retryFeedItem,
      toggleFeedFav, formatLikeCount,
      openTheaterFromFeed,
      toggleFeedPlay,
      feedProgressPercent,
      saveFeedProgress,
      switchEpisode,
      playPrevEpisode,
      playNextEpisode,
      togglePlay,
      seekByClick,
      changeSpeed,
      changeVolume,
      toggleMute,
      toggleFullscreen,
      isPictureInPicture,
      pipSupported,
      togglePictureInPicture,
      onEnterPictureInPicture,
      onLeavePictureInPicture,
      updateInfo,
      updateModalVisible,
      dismissUpdateModal,
      confirmUpdateFromModal,
      updateResultNotice,
      dismissUpdateResult,
      openUpdateDownload,
      dismissUpdate,
      updatePhase,
      updateProgress,
      updateBadgeVisible,
      updateMenuLabel,
      updateError,
      startAutoUpdate,
      checkForUpdate,
      checkForUpdateFromMenu,
      enhanceCanvas,
      enhanceEnabled,
      enhanceActive,
      toggleEnhance,
      fitMode,
      toggleFitMode,
      handleVideoClick,
      toggleFavCurrent,
      onPlay,
      onPause,
      onCanPlay,
      onLoadedMetadata,
      onTimeUpdate,
      onEnded,
      onVideoError,
      retryCurrentEpisode,
      formatTime,
      isEpisodeWatched,
      onImageError,
      keepPlayerFocus,
      actors,
      actorPage,
      actorGender,
      actorHasMore,
      actorRankDate,
      loadingActors,
      activeActor,
      activeActorDetail,
      actorWorks,
      actorWorksOffset,
      actorWorksTotal,
      actorWorksHasMore,
      loadingActorWorks,
      loadingMoreWorks,
      actorWorksError,
      loadActorRankings,
      changeActorPage,
      switchActorGender,
      openActorDetail,
      closeActorDetail,
      loadMoreActorWorks,
      retryLoadActorWorks,
      switchToRelatedActor,
      playActorWork,
      getRankChangeClass,
      onAvatarError,
      catalogError,
      onActorModalKeydown,
      showDramaDetailModal,
      openDramaDetail,
      closeDramaDetail,
      openActorFromDrama,
      onDramaModalKeydown,
      relatedSeasons,
      isCheckingSeasons,
      seriesBaseTitle,
      showSeasonsModal,
      sidebarTab,
      titleCopied,
      copyDramaTitle,
      openSeasonsModal,
      closeSeasonsModal,
      onSeasonsModalKeydown,
      selectSeason,
      searchSeriesGlobally,
      openSeasonsModalFromDetail,
      openSeasonsModalForDrama,
      parseSeasonInfo,
      fetchRelatedSeasons,
      showAppMenu, windowControl, refreshWindowControl, applyWindowAction, theaterLayout, toggleTheaterLayout, raceSourceEnabled, toggleRaceSource,
      showAboutModal, appVersion,
      showShortcutsModal,
      toggleAppMenu,
      closeAppMenu,
      openAboutModal,
      closeAboutModal,
      openShortcutsModal,
      closeShortcutsModal,
      showDiagnosticsModal, diagnosticsText, diagnosticsLoading, openDiagnosticsModal, closeDiagnosticsModal, copyDiagnostics, exportDiagnostics,
      openLogDir,
      openLogFile,
      openGithubRepo,
      resetDevice,
      currentDeviceId,
      isResettingDevice
    };
  }
});
if (typeof window !== 'undefined') {
  window.__app = app.mount('#app');
} else {
  app.mount('#app');
}
