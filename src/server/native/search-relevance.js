// Upstream search may substitute popular dramas when no keyword matches exist.
// Match only searchable metadata, never IDs, cover URLs or unrelated payload fields.
//
// 模糊匹配（1.2.5）：精确子串仍优先（tier 2）；子串不命中时，每个词允许与
// 结构化元数据里的短候选片段做近似匹配（tier 1）。宁可少报，不要错报一堆
// 不相干的剧，所以模糊只认标题/名字/标签/分类/演员这类短字段，绝不拿长
// 简介正文做编辑距离——长正文里 1~2 个编辑距离几乎总能撞上。
function textOf(value) {
if (Array.isArray(value)) return value.map(textOf).join(' ');
if (value && typeof value === 'object') {
return ['name', 'nickname', 'tag_name', 'title', 'text', 'sub_title']
.map(key => textOf(value[key])).join(' ');
}
return typeof value === 'string'? value.replace(/<[^>]*>/g, '')
.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
.replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'")
.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
.normalize('NFKC').toLowerCase(): '';
}

// 模糊候选片段：整个字段够短（标题/人名/单个标签）时整体算一个片段；
// 再按空白/标点切词，短词（≤16 字）也算片段。长简介正文不整体入选，
// 切出来的长句子也不入选（只认精确子串），但简介里的短句仍可参与模糊——
// 这样既覆盖剧情关键词打错字，又避免长正文里 1~2 个编辑距离随处撞上。
function fuzzyFragments(fields) {
const fragments = [];
for (const field of fields) {
const text = textOf(field);
if (!text) continue;
if (text.length <= 24) fragments.push(text);
for (const token of text.split(/[\s,，、；;|/·:：!！?？.。\-_()（）[\]{}]+/).filter(Boolean)) {
if (token.length <= 16 && token!== text) fragments.push(token);
}
}
return fragments;
}

// 编辑距离阈值（按词长）：单字只认精确；2~4 字允许 1；5~6 字允许 2；
// ≥7 字按长度的三分之一向下取整。
function fuzzyThreshold(len) {
if (len <= 1) return 0;
if (len <= 4) return 1;
if (len <= 6) return 2;
return Math.floor(len / 3);
}

// 带上限的编辑距离（Levenshtein）：一旦确认超过 cap 就提前返回 cap+1。
function editDistanceWithin(a, b, cap) {
const m = a.length, n = b.length;
if (Math.abs(m - n) > cap) return cap + 1;
let prev = new Array(n + 1);
let cur = new Array(n + 1);
for (let j = 0; j <= n; j++) prev[j] = j;
for (let i = 1; i <= m; i++) {
cur[0] = i;
let rowMin = cur[0];
const ai = a[i - 1];
for (let j = 1; j <= n; j++) {
const cost = ai === b[j - 1]? 0: 1;
cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
if (cur[j] < rowMin) rowMin = cur[j];
}
if (rowMin > cap) return cap + 1;
const tmp = prev; prev = cur; cur = tmp;
}
return prev[n];
}

function isSubsequence(term, fragment) {
let i = 0;
for (const ch of fragment) {
if (ch === term[i]) i++;
if (i === term.length) return true;
}
return false;
}

// 单个词的模糊命中：打错一字（同长替换）、少一字/多一字（滑窗长度 L-1~L+1
// 内编辑距离达标）、零散记起的几个字（≥3 字时子序列命中）。
// 纯数字词（年份/编号）只认精确，不参与模糊，避免 2024 撞上 2025 之类。
function termFuzzyMatches(term, fragments) {
if (/^\d+$/.test(term)) return false;
const threshold = fuzzyThreshold(term.length);
if (threshold === 0) return false;
const len = term.length;
for (const frag of fragments) {
if (frag.length < 2) continue;
if (len >= 3 && isSubsequence(term, frag)) return true;
const maxW = Math.min(frag.length, len + 1);
for (let w = Math.max(2, len - 1); w <= maxW; w++) {
for (let i = 0; i + w <= frag.length; i++) {
if (editDistanceWithin(term, frag.slice(i, i + w), threshold) <= threshold) return true;
}
}
}
return false;
}

// 匹配档位：0 不命中 / 1 模糊命中 / 2 精确命中（全部词都是子串）。
// 多词时每个词都要命中（精确或模糊皆可），词与词之间不要求顺序。
function searchMatchTier(keyword,...fields) {
const terms = textOf(keyword).trim().split(/\s+/).filter(Boolean);
if (!terms.length) return 0;
const metadata = fields.map(textOf).join(' ');
if (terms.every(term => metadata.includes(term))) return 2;
const fragments = fuzzyFragments(fields);
if (terms.every(term => metadata.includes(term) || termFuzzyMatches(term, fragments))) return 1;
return 0;
}

function matchesSearchKeyword(keyword,...fields) {
return searchMatchTier(keyword,...fields) > 0;
}

module.exports = { matchesSearchKeyword, searchMatchTier};
