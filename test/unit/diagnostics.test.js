const { test } = require('node:test');
const assert = require('node:assert/strict');
const { maskSensitive, maskId, collectDiagnostics } = require('../../src/server/services/diagnostics');

test('diagnostics masking hides device ids, tokens, cookies and proxy credentials', () => {
  const masked = maskSensitive([
    'device_id=123456789012345 iid=987654321098765',
    'anonymous register cdid=91d56f7e-c027-4ce9-9a3c-229d59a13c3b',
    'Authorization: Bearer abcdef0123456789abcdef0123456789',
    'Cookie: session=supersecretvalue',
    'https://user:pass@proxy.example.com:8080/path?token=abc123&sign=xyz',
    'key=0123456789abcdef0123456789abcdef0123456789abcdef'
  ].join('\n'));
  assert.ok(!masked.includes('123456789012345'));
  assert.ok(!masked.includes('987654321098765'));
  assert.ok(!masked.includes('91d56f7e-c027-4ce9-9a3c-229d59a13c3b'));
  assert.ok(masked.includes('cdid=91d***3b'));
  assert.ok(!masked.includes('supersecretvalue'));
  assert.ok(!masked.includes('user:pass'));
  assert.ok(!masked.includes('abc123'));
  assert.equal(maskId('123456789012345'), '123***45');
  assert.equal(maskId(''), '（无）');
});

test('collectDiagnostics reports readiness and never leaks full device id or proxy values', () => {
  const { text, helperReady, ffmpegReady } = collectDiagnostics({
    version: '1.2.6',
    preferences: { danmakuEnabled: true },
    recentLogs: ['[INFO] device_id=123456789012345 token=secretvalue'],
    env: { HTTPS_PROXY: 'http://user:pass@127.0.0.1:7890' },
    deviceId: '123456789012345',
    exists: () => false
  });
  assert.equal(helperReady, false);
  assert.equal(ffmpegReady, false);
  assert.match(text, /版本: 1\.2\.6/);
  assert.match(text, /代理环境变量: 已设置（HTTPS_PROXY，值不显示）/);
  assert.ok(!text.includes('123456789012345'));
  assert.ok(!text.includes('secretvalue'));
  assert.ok(!text.includes('user:pass'));
});
