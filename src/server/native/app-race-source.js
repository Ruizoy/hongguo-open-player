// SPDX-License-Identifier: GPL-3.0-only
// 多节点竞速取源（移植自上游 jackotom/hongguo-drama 9.9.1
// src/native/app-race-source.js 的对冲竞速思路，按本仓库安全口径收窄）：
// - 复用调用方已有的同一设备会话，绝不注册额外设备、不轮换身份；
// - 并发上限默认 2，第二个节点延迟对冲启动（首节点快时不发多余请求）；
// - 首个成功者胜出，立即取消其余在飞请求；
// - 外层取消（用户切集/断开）同步取消全部子请求；
// - 全部失败才抛错（抛最后一个错误），单节点失败不影响其他节点。
// 默认关闭，由偏好 raceSourceEnabled 显式开启（见 app-source.js）。

function createHedgedRace({ maxConcurrent = 2, hedgeDelayMs = 450 } = {}) {
  const cap = Math.max(1, Math.min(3, Number(maxConcurrent) || 2));
  const delay = Math.max(0, Number(hedgeDelayMs) || 0);

  // tasks: Array<(signal) => Promise<value>>；value 为 null/undefined 视为
  // 该节点无结果（继续等其他节点），抛错视为该节点失败。
  async function race(tasks, outerSignal) {
    const list = (Array.isArray(tasks) ? tasks : []).slice(0, cap);
    if (!list.length) return null;
    if (outerSignal?.aborted) throw outerSignal.reason;

    return new Promise((resolve, reject) => {
      const controllers = list.map(() => new AbortController());
      let settled = false;
      let finished = 0;
      let lastError = null;
      let hedgeTimer = null;

      const cleanup = () => {
        if (hedgeTimer) clearTimeout(hedgeTimer);
        outerSignal?.removeEventListener('abort', onOuterAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        for (const controller of controllers) {
          if (!controller.signal.aborted) controller.abort(new Error('Race superseded'));
        }
        fn(value);
      };
      const onOuterAbort = () => finish(reject, outerSignal.reason);
      outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

      const launch = index => {
        if (settled || index >= list.length) return;
        // 下一个节点延迟对冲：首节点在延迟内成功就不会发出第二个请求
        if (index + 1 < list.length) {
          hedgeTimer = setTimeout(() => launch(index + 1), delay);
        }
        Promise.resolve()
          .then(() => list[index](controllers[index].signal))
          .then(value => {
            if (settled) return;
            if (value !== null && value !== undefined) {
              finish(resolve, value);
              return;
            }
            finished++;
            if (finished >= list.length) finish(resolve, null);
            else if (hedgeTimer) { clearTimeout(hedgeTimer); launch(index + 1); }
          })
          .catch(error => {
            if (settled) return;
            // 业务拒绝是设备级信号：立即停掉其他节点并上抛，不继续竞速
            if (error?.code === 'BUSINESS_REJECTED') {
              finish(reject, error);
              return;
            }
            if (!controllers[index].signal.aborted) lastError = error;
            finished++;
            if (finished >= list.length) {
              if (lastError) finish(reject, lastError);
              else finish(resolve, null);
            } else if (hedgeTimer) { clearTimeout(hedgeTimer); launch(index + 1); }
          });
      };
      launch(0);
    });
  }

  return { race };
}

module.exports = { createHedgedRace };
