const { test } = require('node:test');
const assert = require('node:assert/strict');
const { matchesSearchKeyword, searchMatchTier } = require('../../src/server/native/search-relevance');

test('fuzzy: exact substring is tier 2 (title, intro, tags, cast)', () => {
  assert.equal(searchMatchTier('离婚', '离婚以后'), 2);
  assert.equal(searchMatchTier('离婚', '一生相伴', '离婚后的故事'), 2);
  assert.equal(searchMatchTier('离婚', '都市生活', ['爱情', '离婚']), 2);
  assert.equal(searchMatchTier('代高政', '重逢', [{ nickname: '代高政' }]), 2);
  assert.equal(matchesSearchKeyword('离婚', '离婚以后'), true);
});

test('fuzzy: one wrong character still matches as tier 1', () => {
  // 打错一个字：婚 -> 昏（同长替换，编辑距离 1）
  assert.equal(searchMatchTier('离昏以后', '离婚以后'), 1);
  assert.equal(searchMatchTier('离昏', '离婚以后'), 1);
  assert.equal(matchesSearchKeyword('离昏以后', '离婚以后'), true);
});

test('fuzzy: missing a character still matches as tier 1', () => {
  // 少一个字：离以后（丢了“婚”），子序列命中
  assert.equal(searchMatchTier('离以后', '离婚以后'), 1);
  assert.equal(searchMatchTier('重生现代当首富', '重生之我在现代当首富'), 1);
});

test('fuzzy: multi-word terms match out of order, fuzzy tier if any term is fuzzy', () => {
  assert.equal(searchMatchTier('爱情 离婚', '离婚以后', ['爱情']), 2);
  assert.equal(searchMatchTier('离婚 爱情', '离婚以后', ['爱情']), 2);
  assert.equal(searchMatchTier('离昏 爱情', '离婚以后', ['爱情']), 1);
  // 多词时每个词都要命中：第二个词完全不相干 -> 0
  assert.equal(searchMatchTier('离昏 外星人', '离婚以后', ['爱情']), 0);
});

test('fuzzy: completely unrelated words never match', () => {
  assert.equal(searchMatchTier('zzzxqv987654321', '离婚以后'), 0);
  assert.equal(searchMatchTier('外星人攻打地球', '离婚以后'), 0);
  assert.equal(searchMatchTier('外星人', '离婚以后', '都市生活'), 0);
  assert.equal(matchesSearchKeyword('zzzxqv987654321', '离婚以后'), false);
});

test('fuzzy: single-character terms and pure numbers only match exactly', () => {
  assert.equal(searchMatchTier('离', '离婚以后'), 2);
  assert.equal(searchMatchTier('昏', '离婚以后'), 0);
  assert.equal(searchMatchTier('2024', '2024往事'), 2);
  assert.equal(searchMatchTier('2025', '2024往事'), 0);
  // 剧集编号不参与模糊：只差一位数字也不认（编号本就不在可搜索元数据里）
  assert.equal(searchMatchTier('123457', '离婚以后'), 0);
});

test('fuzzy: long intro text only contributes its short clauses, never a whole-text slide', () => {
  const longIntro = '这是一个很长很长的故事，讲述主人公离家出走之后在城市里打拼，'
    + '经历了许多风风雨雨，最终找到了属于自己的幸福生活，全文超过一百个字，'
    + '中间还夹杂着各种各样的情节和人物，足够长到让编辑距离随处都能撞上。';
  // 简介里的短句仍可参与模糊：'距离'与'离昏'只差 1 字（2 字词阈值 1），
  // 这是按词长给阈值时接受的宽松度，模糊档排在精确档之后，不会压过精确结果。
  assert.equal(searchMatchTier('离昏', '无关标题', longIntro), 1);
  // 但不相干的词仍然 0 结果：长正文不会让什么词都撞上
  assert.equal(searchMatchTier('外星人', '无关标题', longIntro), 0);
  assert.equal(searchMatchTier('离昏', '无关标题', '这是一个很长很长的故事，讲述主人公出走之后在城市里打拼，经历了许多风风雨雨，最终找到了属于自己的幸福生活。'), 0);
  // 简介里的精确子串仍是精确档
  assert.equal(searchMatchTier('离家出走', '无关标题', longIntro), 2);
});

test('fuzzy: threshold grows with term length', () => {
  // 5 字词允许 2 个编辑距离
  assert.equal(searchMatchTier('离婚以后了', '离婚以后'), 1);
  // 7 字词允许 2 个编辑距离；4 个错字则超出
  assert.equal(searchMatchTier('重生之我再现代当首富', '重生之我在现代当首富'), 1);
  assert.equal(searchMatchTier('重生之你再明天当首富', '重生之我在现代当首富'), 0);
});
