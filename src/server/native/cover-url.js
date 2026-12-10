// 封面 URL 归一化（搜索/目录/详情共用）。
//
// App 与官网返回的封面常是 HEIC 变体（fqnovelpic / byteimg 的 /novel-pic/
// 下、带 ~tplv-….heic 后缀），Chromium 解不了 HEIC，直接当 <img> src 会
// 触发 @error → 界面显示“暂无封面”。与目录（catalogCover）一致，把这类
// HEIC 换成公开 JPEG 变体；非 HEIC 的 http(s) 链接原样放行；其余一律置空。
// 注意：hongguo-app-catalog 的 catalogCover 与这里同一份逻辑，改动时两边
// 保持一致（catalogCover 直接委托给本函数）。
function displayCoverUrl(value) {
  const raw = String(value || '').trim();
  // 与 appCover 同口径：只认 http(s)，HEIC 直接判不兼容。
  const compatible = /^https?:\/\//i.test(raw) && !/\.heic(?:\?|$)/i.test(raw) ? raw : '';
  try {
    const url = new URL(raw);
    if (!/\.heic$/i.test(url.pathname)) return compatible;
    if (!['http:', 'https:'].includes(url.protocol) ||
        !/(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(url.hostname) ||
        !url.pathname.startsWith('/novel-pic/') || !url.pathname.includes('~')) return '';
    // Verified public JPEG object variant (aston314/hongguo-tv); do not reuse HEIC signatures.
    return `https://p3-novel.byteimg.com${url.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
  } catch (_) {
    return compatible;
  }
}

module.exports = { displayCoverUrl };
