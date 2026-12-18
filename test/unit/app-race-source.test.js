const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHedgedRace } = require('../../src/server/native/app-race-source');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('hedged race: fast first node wins without launching second', async () => {
  const { race } = createHedgedRace({ maxConcurrent: 2, hedgeDelayMs: 50 });
  let secondLaunched = false;
  const value = await race([
    async () => 'first',
    async () => { secondLaunched = true; return 'second'; }
  ]);
  assert.equal(value, 'first');
  await sleep(70);
  assert.equal(secondLaunched, false);
});

test('hedged race: slow first node hedges to second and cancels loser', async () => {
  const { race } = createHedgedRace({ maxConcurrent: 2, hedgeDelayMs: 10 });
  let loserAborted = false;
  const value = await race([
    signal => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { loserAborted = true; reject(signal.reason); });
      setTimeout(() => resolve('slow'), 200);
    }),
    async () => 'fast-second'
  ]);
  assert.equal(value, 'fast-second');
  assert.equal(loserAborted, true);
});

test('hedged race: all fail throws last error; empty results resolve null', async () => {
  const { race } = createHedgedRace({ maxConcurrent: 2, hedgeDelayMs: 0 });
  await assert.rejects(race([
    async () => { throw new Error('node-a down'); },
    async () => { throw new Error('node-b down'); }
  ]), /node-b down/);
  assert.equal(await race([async () => null, async () => null]), null);
});

test('hedged race: business rejection stops race immediately', async () => {
  const { race } = createHedgedRace({ maxConcurrent: 2, hedgeDelayMs: 0 });
  let secondAborted = false;
  let secondLaunched = false;
  await assert.rejects(race([
    async () => { throw Object.assign(new Error('rejected'), { code: 'BUSINESS_REJECTED' }); },
    signal => { secondLaunched = true; return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { secondAborted = true; reject(signal.reason); });
      setTimeout(() => resolve('late'), 200);
    }); }
  ]), /rejected/);
  assert.ok(secondAborted || !secondLaunched); // 已启动则被取消，未启动则不再启动
});

test('hedged race: outer abort cancels children; concurrency cap respected', async () => {
  const { race } = createHedgedRace({ maxConcurrent: 2, hedgeDelayMs: 0 });
  const controller = new AbortController();
  let aborted = 0;
  const pending = race([
    signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted++; reject(signal.reason); })),
    signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted++; reject(signal.reason); })),
    async () => 'never-launched-over-cap'
  ], controller.signal);
  await sleep(10);
  controller.abort(new Error('user switched episode'));
  await assert.rejects(pending, /user switched episode/);
  assert.equal(aborted, 2);
});
