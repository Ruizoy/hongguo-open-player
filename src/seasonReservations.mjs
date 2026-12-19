// 预约下一季：本地持久化（localStorage），启动/打开面板时查是否已上线。
export const RESERVATIONS_KEY = 'hongguo:season-reservations:v1';
export const RESERVATIONS_EVENT = 'hongguo:season-reservations-changed';

const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function chineseNumber(value) {
  let n = 0, digit = 0;
  for (const char of value) {
    if (char === '十' || char === '百') { n += (digit || 1) * (char === '十' ? 10 : 100); digit = 0; }
    else digit = digits[char] || 0;
  }
  return /[十百]/.test(value) ? n + digit : Number([...value].map(char => digits[char]).join(''));
}

// 与 native/watch-history.js seasonTitle 同口径（渲染层不能 require CJS native）。
export function parseSeasonTitle(title) {
  const raw = String(title || '').trim();
  const text = raw.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const match = text.match(/^(.*?)(?:(?:第)?([一二三四五六七八九十百零两\d]+)[季部]|[（(](?:第)?([一二三四五六七八九十百零两\d]+)(?:[季部])?[）)]|season(\d+))$/i);
  if (!match) return { base: text, baseTitle: raw, season: 1, explicit: false };
  const value = match[2] || match[3] || match[4];
  let season = Number(value);
  if (!Number.isFinite(season)) season = chineseNumber(value);
  if (!Number.isSafeInteger(season) || season < 1 || season > 99) return { base: text, baseTitle: raw, season: 1, explicit: false, invalid: true };
  // 展示用基础名：从原标题里去掉季后缀
  const baseTitle = raw.replace(/(?:第[一二三四五六七八九十百零两\d]+[季部]|[（(](?:第)?[一二三四五六七八九十百零两\d]+(?:[季部])?[）)]|season\s*\d+)\s*$/i, '').trim() || raw;
  return { base: match[1], baseTitle, season, explicit: true };
}

export const reservationId = (base, expectedSeason) => `${base}#${expectedSeason}`;

function defaultStorage() {
  try { return window.localStorage; } catch { return null; }
}

export function readReservations(storage = defaultStorage()) {
  try {
    const items = JSON.parse(storage?.getItem(RESERVATIONS_KEY) || '[]');
    if (!Array.isArray(items)) return [];
    return items.filter(item => item && typeof item.base === 'string' && item.base
      && Number.isInteger(item.expectedSeason) && item.expectedSeason >= 2
      && typeof item.sourceSeriesId === 'string' && item.sourceSeriesId);
  } catch { return []; }
}

function writeReservations(items, storage = defaultStorage()) {
  storage?.setItem(RESERVATIONS_KEY, JSON.stringify(items));
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(RESERVATIONS_EVENT, { detail: items }));
    }
  } catch {}
  return items;
}

export function findReservation(items, base, expectedSeason) {
  return items.find(item => item.base === base && item.expectedSeason === expectedSeason) || null;
}

// seasons: 所有季列表（{series_id, series_title, season}）；返回下一季信息。
export function nextSeasonInfo(currentTitle, seasons = []) {
  const parsed = parseSeasonTitle(currentTitle);
  const known = (seasons || []).map(item => Number(item.season)).filter(s => Number.isInteger(s) && s >= 1);
  const maxSeason = Math.max(parsed.season || 1, ...known, 1);
  const expectedSeason = maxSeason + 1;
  const existing = (seasons || []).find(item => Number(item.season) === expectedSeason) || null;
  return { base: parsed.base, baseTitle: parsed.baseTitle, currentSeason: parsed.season, maxSeason, expectedSeason, existing };
}

export function reserveNextSeason({ currentTitle, seasons = [], sourceSeriesId, cover = '' }, storage = defaultStorage(), now = Date.now()) {
  const info = nextSeasonInfo(currentTitle, seasons);
  if (info.existing) return { reservation: null, info, alreadyOut: true };
  const items = readReservations(storage);
  const existing = findReservation(items, info.base, info.expectedSeason);
  if (existing) return { reservation: existing, info, alreadyOut: false };
  const reservation = {
    id: reservationId(info.base, info.expectedSeason),
    base: info.base,
    baseTitle: info.baseTitle,
    expectedSeason: info.expectedSeason,
    sourceSeriesId: String(sourceSeriesId || ''),
    sourceTitle: String(currentTitle || ''),
    cover: typeof cover === 'string' ? cover : '',
    reservedAt: now,
    status: 'reserved',
    availableSeriesId: '',
    availableTitle: '',
  };
  writeReservations([...items, reservation], storage);
  return { reservation, info, alreadyOut: false };
}

export function cancelReservation(id, storage = defaultStorage()) {
  return writeReservations(readReservations(storage).filter(item => item.id !== id), storage);
}

export function completeReservation(id, storage = defaultStorage()) {
  return cancelReservation(id, storage);
}

export function markReservationAvailable(id, available, storage = defaultStorage()) {
  const items = readReservations(storage).map(item => item.id === id
    ? { ...item, status: 'available', availableSeriesId: String(available.series_id), availableTitle: String(available.series_title || ''), availableAt: Date.now() }
    : item);
  return writeReservations(items, storage);
}

// 检查已预约是否上线。findSeasons(reservation) -> 所有季数组（复用 direction=all 补搜）。
export async function checkReservations(findSeasons, storage = defaultStorage()) {
  const items = readReservations(storage);
  const newlyAvailable = [];
  for (const item of items) {
    if (item.status === 'available') continue;
    try {
      const seasons = await findSeasons(item);
      const hit = (seasons || []).find(season => Number(season.season) >= item.expectedSeason && season.series_id);
      if (hit) {
        markReservationAvailable(item.id, hit, storage);
        newlyAvailable.push({ ...item, status: 'available', availableSeriesId: String(hit.series_id), availableTitle: String(hit.series_title || '') });
      }
    } catch {}
  }
  return { reservations: readReservations(storage), newlyAvailable };
}

export function subscribeReservations(callback) {
  const refresh = event => {
    if (event.type === 'storage' && event.key !== RESERVATIONS_KEY && event.key !== null) return;
    if (event.type === RESERVATIONS_EVENT && Array.isArray(event.detail)) { callback(event.detail); return; }
    callback(readReservations());
  };
  window.addEventListener(RESERVATIONS_EVENT, refresh);
  window.addEventListener('storage', refresh);
  return () => {
    window.removeEventListener(RESERVATIONS_EVENT, refresh);
    window.removeEventListener('storage', refresh);
  };
}

// 用 electronAPI 查一部的所有季（先登记档案再 direction=all）。
export async function fetchAllSeasons(seriesId) {
  await window.electronAPI.searchResolve(seriesId).catch(() => null);
  const result = await window.electronAPI.findSeriesSequels(seriesId, { direction: 'all' });
  if (!result?.success) throw new Error(result?.error || '查找所有季失败');
  return result.results || [];
}

export async function checkReservationsOnline(storage = defaultStorage()) {
  return checkReservations(item => fetchAllSeasons(item.sourceSeriesId), storage);
}
