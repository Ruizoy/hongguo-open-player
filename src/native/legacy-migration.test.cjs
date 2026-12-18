// SPDX-License-Identifier: GPL-3.0-only
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { candidateLegacyFiles, convertLegacyData, runLegacyMigration } = require('./legacy-migration');

const legacy = {
  history: {
    '111': { series_id: '111', series_title: '剧A', cover: 'https://x/a.jpg', episode_index: 5, vid: 'v5', position_sec: 42.5, duration_sec: 120, updated_at: 1000 },
    '222': { series_id: '222', series_title: '剧B', cover: '', episode_index: 1, vid: '', position_sec: 0, duration_sec: 0, updated_at: 2000 },
    bad: { series_id: 'bad', series_title: '无效' },
  },
  favorites: {
    '111': { series_id: '111', series_title: '剧A', cover: 'https://x/a.jpg', episode_count: 80, updated_at: 900 },
    '333': { series_id: '333', series_title: '剧C', cover: 'https://x/c.jpg', episode_count: 60, updated_at: 800 },
  },
  searchHistory: ['剧A', ' 剧C ', '剧A', ''],
  preferences: { danmakuEnabled: false, volume: 0.6, isMuted: true, playbackRate: '1.25', lightsOff: true, background_compat_transcode: false },
};

test('convertLegacyData maps history/favorites/preferences/search', () => {
  const { playback, series, settingsPatch, counts } = convertLegacyData(legacy, { now: 5000 });
  assert.deepEqual(counts, { history: 2, favorites: 2, searchHistory: 2 });
  assert.equal(playback['111'].vid_index, 5);
  assert.equal(playback['111'].currentTime, 42.5);
  assert.equal(playback['111'].watched, true);
  assert.equal(playback['111'].knownTotal, 5);
  assert.equal(playback['222'].vid_index, 1);
  assert.equal(playback.bad, undefined);
  const byId = Object.fromEntries(series.map((s) => [s.series_id, s]));
  assert.equal(byId['111'].favorite, true);
  assert.equal(byId['111'].total, 80);
  assert.equal(byId['111'].episodes[0].vid, 'v5');
  assert.equal(byId['333'].favorite, true);
  assert.equal(byId['333'].total, 60);
  assert.equal(byId['222'].favorite, undefined);
  assert.equal(settingsPatch.lights_off_mode, true);
  assert.equal(settingsPatch.background_compat_transcode, false);
  assert.equal(settingsPatch.show_danmaku_controls, false);
  assert.deepEqual(settingsPatch.migrated_favorites, ['111', '333']);
  assert.deepEqual(settingsPatch.migrated_search_history, ['剧A', '剧C']);
  assert.equal(settingsPatch.legacy_preferences.volume, 0.6);
  assert.equal(settingsPatch.legacy_preferences.playbackRate, '1.25');
  assert.equal(settingsPatch.legacy_preferences.lightsOff, undefined);
});

test('candidateLegacyFiles covers env, shared userData, appData names, install dir', () => {
  const files = candidateLegacyFiles({
    env: { HONGGUO_DATA_DIR: '/env/data' }, userDataDir: '/ud', appDataDir: '/appdata', execDir: '/install',
  });
  assert.equal(files[0], path.join('/env/data', 'user_data.json'));
  assert.ok(files.includes(path.join('/ud', 'data', 'user_data.json')));
  assert.ok(files.includes(path.join('/appdata', '红果开源播放器', 'data', 'user_data.json')));
  assert.ok(files.includes(path.join('/appdata', 'hongguo-open-player', 'data', 'user_data.json')));
  assert.ok(files.includes(path.join('/install', 'data', 'user_data.json')));
});

function fakeStore() {
  const state = { settings: {}, series: [], playback: {} };
  return {
    state,
    getSettings: () => ({ ...state.settings }),
    saveSettings: (s) => { state.settings = s; },
    getSeries: () => state.series,
    saveSeries: (s) => { state.series = s; },
    getPlayback: () => ({ ...state.playback }),
    savePlayback: (p) => { state.playback = p; },
  };
}

test('runLegacyMigration imports once, is idempotent, keeps newer playback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-legacy-'));
  const userDataDir = path.join(dir, '红果开源播放器');
  fs.mkdirSync(path.join(userDataDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'data', 'user_data.json'), JSON.stringify(legacy));
  const store = fakeStore();
  store.state.playback['222'] = { vid_index: 9, currentTime: 10, updatedAt: 9999, watched: true };
  store.state.settings.lights_off_mode = false; // 用户已在新底座改过，不覆盖
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };

  const first = runLegacyMigration({ store, env: {}, userDataDir, appDataDir: dir, execDir: dir, log, now: 5000 });
  assert.equal(first.status, 'migrated');
  assert.equal(store.state.playback['111'].vid_index, 5);
  assert.equal(store.state.playback['222'].vid_index, 9);
  assert.equal(store.state.series.length, 3);
  assert.equal(store.state.settings.lights_off_mode, false);
  assert.equal(store.state.settings.legacy_migration.version, 1);
  assert.ok(logs.some((m) => m.includes('历史 2 部')));

  const second = runLegacyMigration({ store, env: {}, userDataDir, appDataDir: dir, execDir: dir, log, now: 6000 });
  assert.equal(second.status, 'already-migrated');
  assert.equal(store.state.series.length, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runLegacyMigration without legacy data does not mark or throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-legacy-empty-'));
  const store = fakeStore();
  const result = runLegacyMigration({ store, env: {}, userDataDir: dir, appDataDir: dir, execDir: dir, log: { log() {}, warn() {} } });
  assert.equal(result.status, 'no-legacy-data');
  assert.equal(store.state.settings.legacy_migration, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runLegacyMigration tolerates UTF-8 BOM in user_data.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-legacy-bom-'));
  const userDataDir = path.join(dir, '红果开源播放器');
  fs.mkdirSync(path.join(userDataDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'data', 'user_data.json'), '\uFEFF' + JSON.stringify(legacy));
  const store = fakeStore();
  const result = runLegacyMigration({ store, env: {}, userDataDir, appDataDir: dir, execDir: dir, log: { log() {}, warn() {} }, now: 7000 });
  assert.equal(result.status, 'migrated');
  assert.equal(store.state.playback['111'].vid_index, 5);
  fs.rmSync(dir, { recursive: true, force: true });
});
