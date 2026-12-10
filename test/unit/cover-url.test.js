const { test } = require('node:test');
const assert = require('node:assert/strict');
const { displayCoverUrl } = require('../../src/server/native/cover-url');

// Ground truth: actor.test.js 已验的真实 CDN 形态
//   https://p3-reading-sign.fqnovelpic.com/novel-pic/f46efa4c55e9b146f7d4906fd88ceb4e~tplv-81nmtwyey9.heic?x-expires=123
// → https://p3-novel.byteimg.com/novel-pic/f46efa4c55e9b146f7d4906fd88ceb4e~tplv-shrink:640:0.image

test('HEIC covers on the novel-pic CDN convert to the public JPEG variant', () => {
  assert.equal(
    displayCoverUrl('https://p3-reading-sign.fqnovelpic.com/novel-pic/f46efa4c55e9b146f7d4906fd88ceb4e~tplv-81nmtwyey9.heic?x-expires=123'),
    'https://p3-novel.byteimg.com/novel-pic/f46efa4c55e9b146f7d4906fd88ceb4e~tplv-shrink:640:0.image');
  assert.equal(
    displayCoverUrl('https://p3-novel.byteimg.com/novel-pic/abc123~tplv-81nmtwyey9.heic'),
    'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:640:0.image');
  // 已签名的 JPEG 原样放行
  assert.equal(
    displayCoverUrl('http://p3-reading-sign.fqnovelpic.com/novel-pic/c61a718fd0ac4df9afffc0aae28b43e6~tplv-s85hriknmn-jpeg-v1:144:0.jpeg?lk3s=9b9bd2b1&x-expires=1795796883'),
    'http://p3-reading-sign.fqnovelpic.com/novel-pic/c61a718fd0ac4df9afffc0aae28b43e6~tplv-s85hriknmn-jpeg-v1:144:0.jpeg?lk3s=9b9bd2b1&x-expires=1795796883');
});

test('non-HEIC http(s) covers pass through unchanged', () => {
  assert.equal(displayCoverUrl('https://example.com/poster.jpg'), 'https://example.com/poster.jpg');
  assert.equal(displayCoverUrl('http://example.com/a.png?x=1'), 'http://example.com/a.png?x=1');
  assert.equal(displayCoverUrl('https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image'),
    'https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image');
});

test('unusable covers collapse to empty, never a broken URL', () => {
  assert.equal(displayCoverUrl(''), '');
  assert.equal(displayCoverUrl(null), '');
  assert.equal(displayCoverUrl(undefined), '');
  assert.equal(displayCoverUrl('cover-7704618397866150936'), '');
  assert.equal(displayCoverUrl('/relative/path.jpg'), '');
  assert.equal(displayCoverUrl('data:image/png;base64,AAAA'), '');
  // HEIC 但不在已知 CDN / 路径上：无法换 JPEG 变体，置空而不是返回解不了的原链
  assert.equal(displayCoverUrl('https://example.com/novel-pic/abc~tplv-x.heic'), '');
  assert.equal(displayCoverUrl('https://p3-novel.byteimg.com/other/abc~tplv-x.heic'), '');
  assert.equal(displayCoverUrl('https://p3-novel.byteimg.com/novel-pic/abc.heic'), '');
});
