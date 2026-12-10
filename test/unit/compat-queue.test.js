// SPDX-License-Identifier: GPL-3.0-only
// Tests ported from jackotom/hongguo-drama v9.0 src/native/compat-queue.test.cjs,
// plus a promotion test for the live getPriority() used by our prefetch promotion.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCompatQueue } = require('../../src/server/native/compat-queue');

test('compat queue enforces single concurrency and lets foreground jump ahead of background', async () => {
  const queue = createCompatQueue();
  const order = [];

  const releaseFirst = await queue.acquire({ getPriority: () => 1 });
  order.push('first-started');
  assert.equal(queue.isRunning(), true);
  assert.equal(queue.isBusy(), true);

  const bgPriority = 1;
  const bgPromise = queue.acquire({ getPriority: () => bgPriority }).then(release => {
    order.push('bg-started');
    return release;
  });

  const fgPromise = queue.acquire({ getPriority: () => 2 }).then(release => {
    order.push('fg-started');
    return release;
  });

  assert.equal(queue.pendingCount(), 2);
  releaseFirst();

  const releaseFg = await fgPromise;
  assert.deepEqual(order, ['first-started', 'fg-started']);

  releaseFg();
  const releaseBg = await bgPromise;
  assert.deepEqual(order, ['first-started', 'fg-started', 'bg-started']);
  releaseBg();
  assert.equal(queue.isBusy(), false);
});

test('compat queue cancels queued task cleanly on abort without blocking remaining tasks', async () => {
  const queue = createCompatQueue();
  const releaseFirst = await queue.acquire({ getPriority: () => 2 });

  const controller = new AbortController();
  const cancelled = queue.acquire({ signal: controller.signal, getPriority: () => 1 });
  const next = queue.acquire({ getPriority: () => 1 });

  controller.abort();
  await assert.rejects(cancelled, err => err && err.code === 'ERR_CANCELED' && err.cancelled === true);
  assert.equal(queue.pendingCount(), 1);

  releaseFirst();
  const releaseNext = await next;
  releaseNext();
  assert.equal(queue.isBusy(), false);
});

test('compat queue re-evaluates live priority at drain time, so a promoted waiter jumps ahead', async () => {
  const queue = createCompatQueue();
  const order = [];

  const releaseFirst = await queue.acquire({ getPriority: () => 1 });
  order.push('first-started');

  // Starts as a background prefetch (priority 1), then gets promoted to
  // foreground (priority 3) before the running slot frees up — mirroring
  // a prefetched episode the user switches to while its transcode waits.
  let promoted = false;
  const promotedPromise = queue.acquire({ getPriority: () => (promoted ? 3 : 1) }).then(release => {
    order.push('promoted-started');
    return release;
  });
  const bgPromise = queue.acquire({ getPriority: () => 1 }).then(release => {
    order.push('bg-started');
    return release;
  });

  promoted = true;
  releaseFirst();

  const releasePromoted = await promotedPromise;
  assert.deepEqual(order, ['first-started', 'promoted-started']);
  releasePromoted();
  const releaseBg = await bgPromise;
  assert.deepEqual(order, ['first-started', 'promoted-started', 'bg-started']);
  releaseBg();
  assert.equal(queue.isBusy(), false);
});

test('compat queue rejects immediately when the signal is already aborted', async () => {
  const queue = createCompatQueue();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    queue.acquire({ signal: controller.signal }),
    err => err && err.code === 'ERR_CANCELED' && err.cancelled === true
  );
  assert.equal(queue.isBusy(), false);
});
