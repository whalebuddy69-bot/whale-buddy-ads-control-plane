import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { SqliteStore } from '../src/store.js';
import { BudgetGuardService } from '../src/service.js';
import { CREATOR_BINDING } from '../src/creator-read.js';
import { CREATOR_WEB_POLICY_CLIENTS } from '../src/creator-policy.js';
import { createHttpServer } from '../src/server.js';

const PPAN = 'punpan_020', OWNER = `U${'a'.repeat(32)}`, HASH = createHash('sha256').update(OWNER).digest('hex');
const KEY = 'H'.repeat(43), START = Date.parse('2026-11-27T03:00:00.000Z');
function harness(t) {
  const store = new SqliteStore(); t.after(() => store.close());
  let at = START, failure = null, quota = { state: 'EXHAUSTED', limit: 100, used: 100, errorCode: null };
  const now = () => new Date(at), calls = [];
  store.ensureCreatorPolicy({ now: now() });
  for (const clientId of CREATOR_WEB_POLICY_CLIENTS.slice(1)) store.updateCreatorWebCap({ clientId, revision: 0, capMinor: 1_000_000, actorUserId: 42, now: now() });
  const codeHash = createHash('sha256').update(OWNER).digest('hex');
  store.createLinePairing({ clientId: PPAN, codeHash, createdAt: now(), expiresAt: new Date(at + 60_000) });
  store.consumeLinePairing({ clientId: PPAN, codeHash, lineUserId: OWNER, consumedAt: now() });
  const service = new BudgetGuardService({ store, now, config: { clients: [{ id: PPAN, advertiserId: CREATOR_BINDING.advertiserId,
    lineControl: { enabled: true }, campaignSelector: { expectedTikTokAccountId: CREATOR_BINDING.tiktokAccountId } }] },
    creatorRead: { supports: id => id === PPAN }, creatorWebLineUpdatesEnabled: true,
    creatorWebSrihiwLineSharedOwnerSha256: HASH, creatorWebNnshop5719LineSharedOwnerSha256: HASH,
    creatorWebAshopbythetaLineUseSrihiwOwner: true, creatorWebMyushop4LineUseSrihiwOwner: true,
    creatorWebBubpaShop189LineUseSrihiwOwner: true, creatorWebKoolkool888LineUseSrihiwOwner: true,
    creatorWebBoomkanLineUseSrihiwOwner: true, creatorWebLuckyandrich59LineUseSrihiwOwner: true, creatorWebAllmars77LineUseSrihiwOwner: true,
    logger: { info() {}, warn() {} }, line: {
      async readQuota() { return { ...quota, checkedAt: now().toISOString() }; },
      async push(to, msg, key, options) { calls.push({ to, msg, key, options }); if (failure) throw failure; },
    } });
  const auto = clientId => {
    const operationId = randomUUID();
    store.acquireCreatorWebPolicyLease({ clientId, operationId, revision: 1, now: now(), lineRecipientUserId: OWNER,
      autoBudget: { previousBudgetMinor: 100_000, targetBudgetMinor: 120_000, rounding: 'ceil-baht' } });
    store.finishCreatorWebPolicyLease({ clientId, operationId, outcome: 'APPLIED_VERIFIED', now: now() });
    return operationId;
  };
  return { store, service, calls, auto, now, advance: ms => { at += ms; }, fail: value => { failure = value; }, quota: value => { quota = value; } };
}

test('monthly shortage holds the immutable pending item until capacity is verified and never resets old UNCONFIRMED history', async t => {
  const h = harness(t), old = h.auto(PPAN);
  const claim = h.store.claimCreatorWebAutoLineDelivery({ clientId: PPAN, recipientUserId: OWNER, now: h.now() });
  h.store.finishCreatorWebAutoLineDelivery({ operationId: old, claimToken: claim.claimToken, result: 'UNCONFIRMED', now: h.now() });
  const read = id => h.store.db.prepare('SELECT * FROM creator_web_auto_line_deliveries WHERE operation_id=?').get(id);
  const historical = read(old), current = h.auto(PPAN), original = read(current);
  h.fail({ status: 429, lineErrorCode: 'LINE_MONTHLY_QUOTA' });
  assert.equal((await h.service.processCreatorWebLineUpdates())[0].status, 'LINE_RETRY_PENDING');
  assert.equal(h.calls.length, 1); assert.equal(h.store.getCreatorAutoLineResult({ clientId: PPAN, operationId: current }), 'PENDING');
  h.advance(61_000); await h.service.processCreatorWebLineUpdates(); assert.equal(h.calls.length, 1);
  h.quota({ state: 'UNAVAILABLE', limit: null, used: null, errorCode: 'LINE_TRANSPORT_ERROR' });
  h.advance(61_000); await h.service.processCreatorWebLineUpdates(); assert.equal(h.calls.length, 1);
  h.quota({ state: 'AVAILABLE', limit: 1000, used: 100, errorCode: null }); h.fail(null);
  h.advance(61_000); await h.service.processCreatorWebLineUpdates();
  assert.equal(h.calls.length, 2); assert.equal(h.calls[0].key, h.calls[1].key); assert.deepEqual(h.calls[0].msg, h.calls[1].msg);
  assert.equal(read(current).retry_key, original.retry_key); assert.equal(read(current).recipient_user_id, original.recipient_user_id);
  assert.deepEqual(read(old), historical);
  const health = await h.service.creatorLineHealth();
  assert.equal(health.clients.length, 10); assert.equal(health.worker.inProgress, false); assert.equal(health.worker.lastErrorCode, null);
  assert.equal(health.clients.find(row => row.clientId === PPAN).lastErrorCode, null);
  assert.equal(health.deliveries.unconfirmed, 1); assert.equal(health.deliveries.lastAcceptedAt, h.now().toISOString());
  assert.equal(JSON.stringify(health).includes(OWNER), false); assert.equal(JSON.stringify(health).includes(original.retry_key), false);
});

test('rate limiting is deferred while auth failure remains terminal and diagnostic without an automatic replay', async t => {
  const h = harness(t), op = h.auto(PPAN);
  h.fail({ status: 429, lineErrorCode: 'LINE_RATE_LIMITED' });
  await h.service.processCreatorWebLineUpdates(); await h.service.processCreatorWebLineUpdates(); assert.equal(h.calls.length, 1);
  h.advance(61_000); h.fail({ status: 401, lineErrorCode: 'LINE_AUTH_ERROR' }); await h.service.processCreatorWebLineUpdates();
  assert.equal(h.store.getCreatorAutoLineResult({ clientId: PPAN, operationId: op }), 'UNCONFIRMED');
  h.advance(61_000); h.fail(null); await h.service.processCreatorWebLineUpdates(); assert.equal(h.calls.length, 2);
  assert.equal((await h.service.creatorLineHealth()).clients.find(row => row.clientId === PPAN).lastErrorCode, 'LINE_AUTH_ERROR');
});

test('all ten recipients are served fairly with at most two bounded attempts per cycle', async t => {
  const h = harness(t);
  for (const clientId of CREATOR_WEB_POLICY_CLIENTS) h.auto(clientId);
  for (let i = 0; i < 5; i++) {
    const before = h.calls.length; await h.service.processCreatorWebLineUpdates(); assert.ok(h.calls.length - before <= 2);
  }
  assert.equal(h.calls.length, 10);
  assert.equal(new Set(h.calls.map(row => row.key)).size, 10);
  for (const call of h.calls) { assert.equal(call.options.maxAttempts, 1); assert.ok(call.options.timeoutMs <= 4500); }
  assert.equal((await h.service.creatorLineHealth()).deliveries.pending, 0);
});

test('private read-only line health is fixed-path, authenticated, server-only and never invokes push', async t => {
  const h = harness(t);
  const server = createHttpServer({ service: h.service, store: h.store, clock: h.now, creatorWebPolicyOptions: { key: KEY } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/internal/automation/line-health`;
  const request = init => fetch(url, { ...init, headers: { 'x-creator-web-key': KEY, ...init?.headers } });
  assert.equal((await request({ headers: { 'x-creator-web-key': 'wrong' } })).status, 401);
  assert.equal((await request({ headers: { origin: 'https://report.whalebuddy69.com' } })).status, 403);
  assert.equal((await request({ method: 'POST' })).status, 405);
  const result = await request(); assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  const body = await result.json();
  assert.deepEqual(Object.keys(body).sort(), ['schemaVersion', 'checkedAt', 'quota', 'worker', 'deliveries', 'clients'].sort());
  assert.deepEqual(Object.keys(body.clients[0]).sort(), ['clientId', 'recipientReady', 'pending', 'unconfirmed', 'lastErrorCode'].sort());
  assert.equal(body.quota.state, 'EXHAUSTED'); assert.equal(body.quota.errorCode, null); assert.equal(h.calls.length, 0);
  assert.equal(JSON.stringify(body).includes(OWNER), false); assert.equal(JSON.stringify(body).includes(HASH), false);
});
