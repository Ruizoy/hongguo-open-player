import assert from 'node:assert';
import {
  parseSeasonTitle, nextSeasonInfo, reserveNextSeason, readReservations,
  cancelReservation, checkReservations, completeReservation,
} from '../src/seasonReservations.mjs';

const storage = () => {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};

// 剧名解析
assert.deepStrictEqual(
  (({ base, season, explicit }) => ({ base, season, explicit }))(parseSeasonTitle('全民副本：我能打造九九八十一难第四季')),
  { base: '全民副本:我能打造九九八十一难', season: 4, explicit: true });
assert.strictEqual(parseSeasonTitle('某剧').season, 1);
assert.strictEqual(parseSeasonTitle('某剧第二季').baseTitle, '某剧');

// 下一季判断：已有 1-4 季，下一季第 5 季未出
const seasons14 = [1, 2, 3, 4].map(s => ({ series_id: String(100000 + s), series_title: `全民副本第${s}季`, season: s }));
const info = nextSeasonInfo('全民副本：我能打造九九八十一难第四季', seasons14);
assert.strictEqual(info.expectedSeason, 5);
assert.strictEqual(info.existing, null);

// 预约 + 持久化 + 重复预约不重复
const store = storage();
const r1 = reserveNextSeason({ currentTitle: '全民副本：我能打造九九八十一难第四季', seasons: seasons14, sourceSeriesId: '100004' }, store, 123);
assert.strictEqual(r1.reservation.expectedSeason, 5);
assert.strictEqual(r1.reservation.reservedAt, 123);
reserveNextSeason({ currentTitle: '全民副本：我能打造九九八十一难第四季', seasons: seasons14, sourceSeriesId: '100004' }, store);
assert.strictEqual(readReservations(store).length, 1, '重复预约应只有一条');

// 下一季已出时不预约
const rOut = reserveNextSeason({ currentTitle: '某剧第一季', seasons: [{ series_id: '1', series_title: '某剧第一季', season: 1 }, { series_id: '2', series_title: '某剧第二季', season: 2 }], sourceSeriesId: '1' }, storage());
assert.strictEqual(rOut.alreadyOut, false); // maxSeason=2，期望第 3 季
assert.strictEqual(rOut.reservation.expectedSeason, 3);

// 检查上线：模拟第 5 季已上线
const { newlyAvailable, reservations } = await checkReservations(async () => [
  ...seasons14, { series_id: '100005', series_title: '全民副本：我能打造九九八十一难第五季', season: 5 },
], store);
assert.strictEqual(newlyAvailable.length, 1);
assert.strictEqual(newlyAvailable[0].availableSeriesId, '100005');
assert.strictEqual(reservations[0].status, 'available');

// 未上线不误报
const store2 = storage();
reserveNextSeason({ currentTitle: '某剧第三季', seasons: [{ series_id: '3', series_title: '某剧第三季', season: 3 }], sourceSeriesId: '3' }, store2);
const none = await checkReservations(async () => [{ series_id: '3', series_title: '某剧第三季', season: 3 }], store2);
assert.strictEqual(none.newlyAvailable.length, 0);
assert.strictEqual(readReservations(store2)[0].status, 'reserved');

// 取消 / 完成清除
cancelReservation(readReservations(store2)[0].id, store2);
assert.strictEqual(readReservations(store2).length, 0);
completeReservation(readReservations(store)[0].id, store);
assert.strictEqual(readReservations(store).length, 0);

console.log('PASS season-reservations');
