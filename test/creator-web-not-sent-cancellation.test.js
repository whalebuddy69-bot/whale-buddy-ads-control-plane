import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { SqliteStore } from '../src/store.js';
import { createHttpServer } from '../src/server.js';
import { CREATOR_AUTO_LINE_RETRY_WINDOW_MS } from '../src/creator-web-auto-line.js';

const PPAN = 'punpan_020', LUCKY = 'luckyandrich59', BUBPA = 'bubpa_shop189';
const OWNER = `U${'b'.repeat(32)}`, KEY = 'C'.repeat(43), NOW = new Date('2026-11-27T03:00:00.000Z');
const LATER = ms => new Date(NOW.getTime() + ms);
const PROOF = { previousBudgetMinor: 100_000, targetBudgetMinor: 120_000, rounding: 'ceil-baht' };
function setup(t) {
  const store = new SqliteStore(); t.after(() => store.close()); store.ensureCreatorPolicy({ now: NOW });
  for (const clientId of [LUCKY, BUBPA]) store.updateCreatorWebCap({ clientId, revision: 0, capMinor: 1_000_000, actorUserId: 42, now: NOW });
  const codeHash = createHash('sha256').update(OWNER).digest('hex');
  store.createLinePairing({ clientId: PPAN, codeHash, createdAt: NOW, expiresAt: LATER(60_000) });
  store.consumeLinePairing({ clientId: PPAN, codeHash, lineUserId: OWNER, consumedAt: NOW });
  const lease = (clientId, operationId = randomUUID(), auto = true) => {
    store.acquireCreatorWebPolicyLease({ clientId, operationId, revision: 1, now: NOW, ...(auto ? { autoBudget: PROOF, lineRecipientUserId: OWNER } : {}) });
    return operationId;
  };
  const cancel = (operationId, extra = {}) => store.cancelCreatorWebNotSentLease({ clientId: LUCKY, operationId,
    revision: 1, providerNotSent: true, now: NOW, ...extra });
  return { store, lease, cancel };
}

test('missing-acquire cancellation is durable, idempotent and blocks delayed acquire without releasing another held operation', t => {
  const h = setup(t), other = h.lease(LUCKY), cancelled = randomUUID();
  assert.deepEqual(h.cancel(cancelled), { clientId: LUCKY, operationId: cancelled, status: 'NOT_SENT', acquireCancelled: true, locked: true });
  assert.deepEqual(h.cancel(cancelled), h.cancel(cancelled));
  assert.equal(h.store.db.prepare('SELECT outcome FROM creator_web_policy_leases WHERE operation_id=?').get(other).outcome, null);
  assert.throws(() => h.store.acquireCreatorWebPolicyLease({ clientId: LUCKY, operationId: cancelled, revision: 1, now: NOW }), { code: 'CREATOR_WEB_ACQUIRE_CANCELLED' });
  h.store.finishCreatorWebPolicyLease({ clientId: LUCKY, operationId: other, outcome: 'NOT_SENT', now: NOW });
  assert.equal(h.cancel(cancelled).locked, false);
  assert.throws(() => h.store.db.prepare(`INSERT INTO creator_web_policy_leases
    (operation_id,client_id,policy_revision,acquired_at,expires_at) VALUES (?,?,1,?,?)`).run(cancelled, LUCKY, NOW.toISOString(), LATER(60_000).toISOString()), /durably cancelled/);
  assert.equal(h.store.listAuditEvents({ eventType: 'CREATOR_WEB_ACQUIRE_CANCELLED_NOT_SENT' }).length, 1);
  assert.throws(() => h.cancel(cancelled, { revision: 2 }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  assert.throws(() => h.cancel(cancelled, { clientId: PPAN }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  assert.throws(() => h.store.db.exec('DELETE FROM creator_web_not_sent_cancellations'), /immutable/);
});

test('known NOT_SENT closes only its exact live lease and preserves original Auto proof/key/recipient without any success notice', t => {
  const h = setup(t), op = h.lease(LUCKY);
  const before = h.store.db.prepare('SELECT * FROM creator_web_auto_line_deliveries WHERE operation_id=?').get(op);
  assert.equal(h.cancel(op).locked, false);
  assert.deepEqual(h.store.db.prepare('SELECT * FROM creator_web_auto_line_deliveries WHERE operation_id=?').get(op),
    Object.assign(Object.create(null), before, { state: 'NOT_APPLIED' }));
  assert.equal(h.store.db.prepare('SELECT outcome FROM creator_web_policy_leases WHERE operation_id=?').get(op).outcome, 'NOT_SENT');
  assert.equal(h.store.claimCreatorWebAutoLineDelivery({ clientId: LUCKY, recipientUserId: OWNER, now: NOW }), null);
  assert.deepEqual(h.store.claimCreatorWebLineNotices({ now: NOW }), []);
});

test('cancellation refuses UNKNOWN, applied, wrong revision and quarantined historical operations', t => {
  const h = setup(t), unknown = h.lease(LUCKY);
  assert.throws(() => h.cancel(unknown, { revision: 2 }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  h.store.finishCreatorWebPolicyLease({ clientId: LUCKY, operationId: unknown, outcome: 'OUTCOME_UNKNOWN', now: NOW });
  assert.throws(() => h.cancel(unknown), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  const applied = h.lease(PPAN); h.store.finishCreatorWebPolicyLease({ clientId: PPAN, operationId: applied, outcome: 'APPLIED_VERIFIED', now: NOW });
  assert.throws(() => h.cancel(applied, { clientId: PPAN }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  const old = h.lease(BUBPA); h.store.finishCreatorWebPolicyLease({ clientId: BUBPA, operationId: old, outcome: 'OUTCOME_UNKNOWN', now: NOW });
  const recoveryId = randomUUID();
  h.store.recoverCreatorWebUnknownLease({ clientId: BUBPA, recoveryId, oldOperationId: old, oldCampaignId: '1881580307345762',
    newCampaignId: '1881670184981538', operatorUserId: 42, revision: 1, acknowledgedUnknown: true, now: NOW });
  assert.throws(() => h.cancel(old, { clientId: BUBPA, campaignId: '1881670184981538' }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  assert.throws(() => h.cancel(randomUUID(), { clientId: BUBPA }), { code: 'CREATOR_WEB_CANCELLATION_CONFLICT' });
  assert.equal(h.cancel(randomUUID(), { clientId: BUBPA, campaignId: '1881670184981538' }).status, 'NOT_SENT');
  assert.equal(h.store.db.prepare('SELECT outcome FROM creator_web_policy_leases WHERE operation_id=?').get(old).outcome, 'OUTCOME_UNKNOWN');
});

test('private cleanup works with new-write lease flags off and accepts only an exact trusted no-send proof', async t => {
  const h = setup(t), op = randomUUID();
  const server = createHttpServer({ store: h.store, service: {}, clock: () => NOW,
    creatorWebPolicyOptions: { key: KEY, luckyandrich59LeaseEnabled: false } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/internal/automation/luckyandrich59/policy/cancel-not-sent`;
  const input = { operationId: op, revision: 1, providerNotSent: true };
  const post = (body = input, headers = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body),
    headers: { 'x-creator-web-key': KEY, 'content-type': 'application/json', ...headers } });
  assert.equal((await post(input, { 'x-creator-web-key': 'wrong' })).status, 401);
  assert.equal((await post(input, { origin: 'https://report.whalebuddy69.com' })).status, 403);
  for (const changed of [{ providerNotSent: false }, { providerNotSent: 'true' }, { outcome: 'NOT_SENT' }, { revision: 0 }, { clientId: PPAN }]) {
    assert.equal((await post({ ...input, ...changed })).status, 400);
  }
  const result = await post(); assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { schemaVersion: 1, clientId: LUCKY, operationId: op, status: 'NOT_SENT', acquireCancelled: true, locked: false });
});

test('late verified financial handoff acknowledges the lease but cannot send an old success as new', t => {
  const h = setup(t), op = h.lease(LUCKY);
  const original = h.store.db.prepare('SELECT retry_key,message_text,recipient_user_id FROM creator_web_auto_line_deliveries WHERE operation_id=?').get(op);
  const late = LATER(CREATOR_AUTO_LINE_RETRY_WINDOW_MS + 1);
  assert.deepEqual(h.store.finishCreatorWebPolicyLease({ clientId: LUCKY, operationId: op, outcome: 'APPLIED_VERIFIED', now: late }),
    { operationId: op, outcome: 'APPLIED_VERIFIED', locked: false });
  const row = h.store.db.prepare('SELECT * FROM creator_web_auto_line_deliveries WHERE operation_id=?').get(op);
  assert.equal(row.state, 'EXPIRED'); assert.equal(row.verified_at, late.toISOString()); assert.equal(row.next_attempt_at, null);
  for (const key of ['retry_key','message_text','recipient_user_id']) assert.equal(row[key], original[key]);
  assert.equal(h.store.claimCreatorWebAutoLineDelivery({ clientId: LUCKY, recipientUserId: OWNER, now: late }), null);
  assert.equal(h.store.listAuditEvents({ eventType: 'CREATOR_WEB_AUTO_LINE_STALE_HANDOFF' }).length, 1);
  assert.equal(h.store.getCreatorWebPolicyState({ clientId: LUCKY }).locked, false);
});
