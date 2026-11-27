import assert from 'node:assert/strict';
import test from 'node:test';
import { createCreatorLineQuotaReader, creatorLineFailure } from '../src/creator-line-health.js';
import { LineClient } from '../src/line.js';

const TOKEN = 'fixture-secret-that-must-not-appear';
const BASE = 'https://fixture.invalid/v2/bot/message';
const response = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('quota checks are GET-only, parallel, singleflight and cached for sixty seconds with no credential in the result', async () => {
  let at = Date.parse('2026-11-27T03:00:00.000Z'), release;
  const gate = new Promise(resolve => { release = resolve; }), calls = [];
  const read = createCreatorLineQuotaReader({ accessToken: TOKEN, apiBase: BASE, now: () => new Date(at), fetchImpl: async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error'); assert.equal(init.body, undefined);
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    if (url.endsWith('/consumption')) return response({ totalUsage: 30 });
    await gate; return response({ type: 'limited', value: 100 });
  } });
  const first = read(), second = read();
  assert.equal(calls.length, 2);
  release();
  const values = await Promise.all([first, second]);
  assert.deepEqual(values[0], { state: 'AVAILABLE', limit: 100, used: 30, checkedAt: new Date(at).toISOString(), errorCode: null });
  assert.deepEqual(values[1], values[0]);
  assert.equal(JSON.stringify(values).includes(TOKEN), false);
  await read(); assert.equal(calls.length, 2);
  at += 60_001; await read(); assert.equal(calls.length, 4);
});

test('quota differentiates exhausted and unlimited capacity and never substitutes stale healthy state after failure', async () => {
  let at = Date.parse('2026-11-27T03:00:00.000Z'), mode = 'exhausted';
  const read = createCreatorLineQuotaReader({ accessToken: TOKEN, apiBase: BASE, now: () => new Date(at), fetchImpl: async url => {
    if (mode === 'auth') return new Response(JSON.stringify({ message: TOKEN }), { status: 401 });
    if (url.endsWith('/consumption')) return response({ totalUsage: 100 });
    return response(mode === 'unlimited' ? { type: 'none' } : { type: 'limited', value: 100 });
  } });
  assert.equal((await read()).state, 'EXHAUSTED');
  mode = 'unlimited'; at += 60_001;
  assert.deepEqual(await read(), { state: 'UNLIMITED', limit: null, used: 100, checkedAt: new Date(at).toISOString(), errorCode: null });
  mode = 'auth'; at += 60_001;
  const failed = await read();
  assert.equal(failed.state, 'UNAVAILABLE'); assert.equal(failed.limit, null); assert.equal(failed.used, null);
  assert.equal(failed.errorCode, 'LINE_AUTH_ERROR'); assert.equal(JSON.stringify(failed).includes(TOKEN), false);
});

test('quota network work remains bounded even when a faulty fetch ignores abort, and malformed bodies fail closed', async () => {
  const timeout = createCreatorLineQuotaReader({ accessToken: TOKEN, apiBase: BASE, timeoutMs: 20, fetchImpl: () => new Promise(() => {}) });
  assert.equal((await timeout()).errorCode, 'LINE_TRANSPORT_ERROR');
  for (const value of [{ type: 'limited', value: '100' }, { type: 'limited', value: -1 }, { type: 'other' }]) {
    const read = createCreatorLineQuotaReader({ accessToken: TOKEN, apiBase: BASE,
      fetchImpl: async url => response(url.endsWith('/consumption') ? { totalUsage: 10 } : value) });
    assert.equal((await read()).errorCode, 'LINE_PROTOCOL_ERROR');
  }
  const malformedUnlimited = createCreatorLineQuotaReader({ accessToken: TOKEN, apiBase: BASE,
    fetchImpl: async url => response(url.endsWith('/consumption') ? { totalUsage: 'unknown' } : { type: 'none' }) });
  assert.equal((await malformedUnlimited()).errorCode, 'LINE_PROTOCOL_ERROR');
});

for (const [message, code] of [['You have reached your monthly limit.', 'LINE_MONTHLY_QUOTA'],
  ['The API rate limit has been exceeded. Try again later.', 'LINE_RATE_LIMITED']]) {
  test(`429 ${code} makes one attempt and carries only a sanitized durable classification`, async () => {
    let calls = 0;
    const client = new LineClient({ accessToken: TOKEN, fetchImpl: async () => { calls++; return new Response(JSON.stringify({ message, secret: TOKEN }), { status: 429 }); } });
    await assert.rejects(client.push('fixture-recipient', 'fixture-message', 'fixture-key'), error => {
      assert.equal(error.lineErrorCode, code); assert.equal(error.status, 429);
      assert.equal(creatorLineFailure(error).retryable, true);
      assert.equal(creatorLineFailure(error).quotaHold, code === 'LINE_MONTHLY_QUOTA');
      assert.equal(error.message.includes(TOKEN), false); return true;
    });
    assert.equal(calls, 1);
  });
}

test('authentication errors remain authentication errors and broken response streams retain retryable server status', async () => {
  for (const [status, code] of [[401, 'LINE_AUTH_ERROR'], [403, 'LINE_PERMISSION_ERROR']]) {
    const client = new LineClient({ accessToken: TOKEN, fetchImpl: async () => new Response(TOKEN, { status }) });
    await assert.rejects(client.push('fixture-recipient', 'fixture-message'), error => {
      assert.equal(creatorLineFailure(error).code, code); assert.equal(creatorLineFailure(error).retryable, false); return true;
    });
  }
  const client = new LineClient({ accessToken: TOKEN, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error(TOKEN)); },
  }), { status: 503 }) });
  await assert.rejects(client.push('fixture-recipient', 'fixture-message', 'fixture-key', { maxAttempts: 1, timeoutMs: 10 }), error => {
    assert.equal(creatorLineFailure(error).code, 'LINE_PROVIDER_UNAVAILABLE');
    assert.equal(creatorLineFailure(error).retryable, true); assert.equal(error.message.includes(TOKEN), false); return true;
  });
});
