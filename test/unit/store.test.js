const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Store = require('../../src/server/services/storeService').constructor;

test('store persists atomically, rejects invalid progress, and propagates write failures', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const item = { series_id: '123', position_sec: 12, episode_index: 2 };
  await store.updateProgress(item);
  await store.toggleFavorite(item);
  const reloaded = new Store(dir);
  assert.equal(reloaded.getSeriesProgress('123').position_sec, 12);
  assert.equal(reloaded.isFavorite('123'), true);
  assert.equal(reloaded.isFavorite('toString'), false);
  for (const bad of [{ series_id: '__proto__' }, { ...item, position_sec: -1 }, { ...item, duration_sec: Infinity }]) {
    assert.throws(() => store.updateProgress(bad));
  }
  const original = fs.readFileSync(store.dataFile, 'utf8');
  const rename = store.rename;
  store.rename = async () => { throw new Error('disk failed'); };
  await assert.rejects(store.updateProgress({ ...item, position_sec: 33 }), /disk failed/);
  store.rename = rename;
  assert.equal(store.getSeriesProgress('123').position_sec, 12);
  assert.equal(fs.readFileSync(store.dataFile, 'utf8'), original);
});

test('store serializes writes, retries Windows locks and recovers a corrupt primary from backup', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const originalRename = fs.promises.rename;
  let locks = 0;
  fs.promises.rename = async (...args) => {
    if (args[1] === store.dataFile && locks++ < 2) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return originalRename(...args);
  };
  t.after(() => { fs.promises.rename = originalRename; });
  await Promise.all([store.updateProgress({ series_id: '1' }), store.updateProgress({ series_id: '2' })]);
  assert.ok(locks >= 3);
  assert.equal(store.getHistory().length, 2);
  fs.writeFileSync(store.dataFile, '{broken');
  const recovered = new Store(dir);
  assert.equal(recovered.getHistory().length, 1);
  await recovered.updateProgress({ series_id: '3' });
  assert.equal(new Store(dir).getHistory().length, 2);
});

test('multiple store instances sharing dataDir do not overwrite each other history or favorites', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-multi-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Two instances started with empty directory (e.g. two server processes)
  const storeA = new Store(dir);
  const storeB = new Store(dir);

  // Store A writes progress for series 100
  await storeA.updateProgress({ series_id: '100', series_title: '剧目A', position_sec: 14 });

  // Store B toggles favorite for series 200
  await storeB.toggleFavorite({ series_id: '200', series_title: '剧目B' });

  // Verify that storeB did not overwrite storeA's history
  const storeC = new Store(dir);
  assert.equal(storeC.getSeriesProgress('100')?.position_sec, 14);
  assert.equal(storeC.isFavorite('200'), true);
  assert.equal(storeA.isFavorite('200'), true);
  assert.equal(storeB.getSeriesProgress('100')?.position_sec, 14);
});

test('search history is bounded, deduplicated, persistent and removable', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.updateProgress({ series_id: '123', position_sec: 9 });
  for (let i = 0; i < 12; i++) await store.updateSearchHistory('add', `剧集${i}`);
  await store.updateSearchHistory('add', ' 剧集5 ');
  let reloaded = new Store(dir);
  assert.equal(reloaded.getSearchHistory().length, 10);
  assert.equal(reloaded.getSearchHistory()[0], '剧集5');
  assert.equal(reloaded.getSearchHistory().filter(x => x === '剧集5').length, 1);
  assert.equal(reloaded.getSeriesProgress('123').position_sec, 9);
  await reloaded.updateSearchHistory('remove', '剧集5');
  assert.ok(!reloaded.getSearchHistory().includes('剧集5'));
  await reloaded.updateSearchHistory('clear');
  assert.deepEqual(new Store(dir).getSearchHistory(), []);
  assert.throws(() => store.updateSearchHistory('add', '  '));
});

test('player preferences persist with existing data and reject invalid values', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.updateProgress({ series_id: '123', position_sec: 8 });
  await store.updatePreferences({ volume: 0, isMuted: true, danmakuEnabled: false, danmakuRows: 5, danmakuOpacity: 0.4, danmakuLikesPriority: true, playbackRate: '1.5', fitMode: 'cover' });
  await store.updatePreferences({ volume: 0.5 });
  const loaded = new Store(dir);
  assert.equal(loaded.getPreferences().volume, 0.5);
  assert.equal(loaded.getPreferences().danmakuEnabled, false);
  assert.equal(loaded.getPreferences().danmakuLikesPriority, true);
  assert.equal(loaded.getPreferences().fitMode, 'cover');
  assert.equal(loaded.getSeriesProgress('123').position_sec, 8);
  assert.throws(() => loaded.updatePreferences({ volume: 2 }));
  assert.throws(() => loaded.updatePreferences({ danmakuLikesPriority: 'not-a-bool' }));
  assert.throws(() => loaded.updatePreferences({ arbitrary: true }));
  // 导航入口隐藏列表与关灯模式：合法值持久化，全隐藏/未知入口被拒
  await loaded.updatePreferences({ navHiddenEntries: ['history', 'history', 'favorites'], lightsOff: true });
  assert.deepEqual(new Store(dir).getPreferences().navHiddenEntries, ['history', 'favorites']);
  assert.equal(new Store(dir).getPreferences().lightsOff, true);
  assert.throws(() => loaded.updatePreferences({ navHiddenEntries: ['feed-comic', 'feed-real', 'hot-drama', 'real-drama', 'comic-drama', 'ai-drama', 'history', 'favorites'] }));
  assert.throws(() => loaded.updatePreferences({ lightsOff: 'yes' }));
});

test('store converts HEIC covers to the JPEG variant on write and on read of legacy data', async t => {
  const heic = 'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:300:400.heic';
  const jpeg = 'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:640:0.image';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-cover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.updateProgress({ series_id: '123', series_title: '剧目', cover: heic, episode_index: 2, position_sec: 5 });
  assert.equal(store.getSeriesProgress('123').cover, jpeg);
  assert.equal(store.getHistory()[0].cover, jpeg);
  await store.toggleFavorite({ series_id: '123', series_title: '剧目', cover: heic });
  assert.equal(store.getFavorites()[0].cover, jpeg);

  // 旧版本写入的原始 HEIC 封面：重新加载后读时转换，无需重存即可恢复显示
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-cover-legacy-'));
  t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
  const legacy = {
    history: { '456': { series_id: '456', series_title: '旧剧', cover: heic, episode_index: 1, vid: '', position_sec: 0, duration_sec: 0, watched_indexes: [], updated_at: 1 } },
    favorites: { '456': { series_id: '456', series_title: '旧剧', cover: heic, updated_at: 1 } },
    searchHistory: [],
    preferences: {}
  };
  fs.writeFileSync(path.join(legacyDir, 'user_data.json'), JSON.stringify(legacy));
  const healed = new Store(legacyDir);
  assert.equal(healed.getHistory()[0].cover, jpeg);
  assert.equal(healed.getFavorites()[0].cover, jpeg);
});
