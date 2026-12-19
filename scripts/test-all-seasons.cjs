const assert = require('node:assert');
const { findSeriesSequels } = require('../src/native/series-search');
(async () => {
  const base = '全民副本：我能打造九九八十一难';
  const mk = (season, id) => ({ series_id: String(id), series_title: season === 1 ? `${base}第一季` : `${base}第${'零一二三四五'[season]}季` });
  const search = async (kw) => {
    if (kw === base) return { success: true, results: [mk(4, 100004)] }; // 主搜索只返回第四季
    const m = kw.match(/第(.+?)季/);
    const map = { '一':1,'1':1,'二':2,'2':2,'三':3,'3':3,'五':5,'5':5 };
    const s = m && map[m[1]];
    return { success: true, results: s ? [mk(s, 100000 + s)] : [] };
  };
  const r = await findSeriesSequels(mk(4, 100004), [], search, { direction: 'all' });
  assert(r.success, JSON.stringify(r));
  const seasons = r.results.map(x => x.season).sort((a,b)=>a-b);
  assert(seasons.includes(1), `第一季未找回: ${seasons}`);
  assert.deepStrictEqual(seasons, [1,2,3,4,5]);
  console.log('PASS all-seasons sample', seasons);
})();
