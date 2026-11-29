import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteStore } from '../src/store.js';
import { createHttpServer } from '../src/server.js';

const CLIENT = 'allmars77', PPAN = 'punpan_020', KEY = 'M'.repeat(43), OWNER = `U${'7'.repeat(32)}`;
const NOW = new Date('2026-11-30T03:00:00.000Z'), ROOT = '/internal/automation/allmars77/policy';

test('the confirmed 3000 ceiling initializes only a missing allmars77 row and cannot overwrite later cap or mode changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'allmars77-seed-')), file = join(dir, 'fixture.sqlite');
  let store = new SqliteStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.ensureCreatorPolicy({ now: NOW });
  store.updateCreatorWebCap({ clientId: 'srihiw', revision: 0, capMinor: 500_000, actorUserId: 42, now: NOW });
  const held = randomUUID();
  store.acquireCreatorWebPolicyLease({ clientId: PPAN, operationId: held, revision: 1, now: NOW });
  store.finishCreatorWebPolicyLease({ clientId: PPAN, operationId: held, outcome: 'OUTCOME_UNKNOWN', now: NOW });
  const old = () => ({ policies: store.db.prepare('SELECT * FROM creator_auto_policies WHERE client_id<>? ORDER BY client_id').all(CLIENT),
    leases: store.db.prepare('SELECT * FROM creator_web_policy_leases ORDER BY operation_id').all(),
    outbox: store.db.prepare('SELECT * FROM creator_web_auto_line_deliveries ORDER BY operation_id').all(),
    guards: store.db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name LIKE 'creator_web_%' ORDER BY type,name").all() });
  const before = old();
  assert.equal(store.getCreatorWebPolicyState({ clientId: CLIENT }), null);
  const initial = store.ensureAllmars77CreatorWebPolicy({ now: NOW });
  assert.equal(initial.policy.campaignCapMinor, 300_000);
  assert.equal(initial.policy.clientDailyCapMinor, 300_000);
  assert.equal(initial.policy.revision, 1);
  assert.equal(initial.policy.mode, 'AUTO_PENDING_TEST'); assert.equal(initial.policy.executionEnabled, false);
  assert.equal(initial.locked, false);
  assert.deepEqual(store.ensureAllmars77CreatorWebPolicy({ now: new Date(NOW.getTime() + 1000) }), initial);
  assert.deepEqual(old(), before);
  assert.equal(store.getCreatorWebPolicyState({ clientId: 'nnshop5719' }), null);
  assert.equal(store.getCreatorWebPolicyState({ clientId: PPAN }).locked, true);
  store.updateCreatorWebCap({ clientId: CLIENT, revision: 1, capMinor: 440_000, actorUserId: 42, now: NOW });
  store.db.prepare("UPDATE creator_auto_policies SET mode='PAUSED' WHERE client_id=?").run(CLIENT);
  const edited = store.getCreatorWebPolicyState({ clientId: CLIENT });
  assert.deepEqual(store.ensureAllmars77CreatorWebPolicy({ now: new Date(NOW.getTime() + 2000) }), edited);
  store.close(); store = new SqliteStore(file);
  assert.deepEqual(store.ensureAllmars77CreatorWebPolicy({ now: new Date(NOW.getTime() + 3000) }), edited);
  assert.deepEqual(old(), before);
  assert.equal(store.listAuditEvents({ eventType: 'CREATOR_POLICY_INITIALIZED' }).filter(event => event.details.clientId === CLIENT).length, 1);
});

test('allmars77 manual and ceil-Auto lanes respect its exact ceiling and recipient consent while another account is UNKNOWN', async t => {
  const store = new SqliteStore(); t.after(() => store.close());
  store.ensureCreatorPolicy({ now: NOW }); store.ensureAllmars77CreatorWebPolicy({ now: NOW });
  const codeHash = createHash('sha256').update(OWNER).digest('hex');
  store.createLinePairing({ clientId: PPAN, codeHash, createdAt: NOW, expiresAt: new Date(NOW.getTime() + 60_000) });
  store.consumeLinePairing({ clientId: PPAN, codeHash, lineUserId: OWNER, consumedAt: NOW });
  const other = randomUUID(); store.acquireCreatorWebPolicyLease({ clientId: PPAN, operationId: other, revision: 1, now: NOW });
  store.finishCreatorWebPolicyLease({ clientId: PPAN, operationId: other, outcome: 'OUTCOME_UNKNOWN', now: NOW });
  let consent = false;
  const server = createHttpServer({ store, clock: () => NOW, service: { creatorWebAutoLineRecipient: id => consent && id === CLIENT ? OWNER : null },
    creatorWebPolicyOptions: { key: KEY, allmars77LeaseEnabled: true, capWriteEnabled: true } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path = ROOT, input) => {
    const r = await fetch(base + path, { headers: { 'x-creator-web-key': KEY, ...(input ? { 'content-type': 'application/json' } : {}) },
      ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  assert.equal((await request()).body.campaignCapMinor, 300_000);
  assert.equal((await request()).body.autoLineReady, false);
  const manual = randomUUID();
  assert.equal((await request(`${ROOT}/lease`, { operationId: manual, revision: 1 })).status, 200);
  assert.equal((await request(`${ROOT}/finish`, { operationId: manual, outcome: 'NOT_SENT' })).status, 200);
  const operationId = randomUUID(), autoBudget = { previousBudgetMinor: 249_999, targetBudgetMinor: 300_000, rounding: 'ceil-baht' };
  assert.equal((await request(`${ROOT}/lease`, { operationId, revision: 1, autoBudget })).body.error.code, 'CREATOR_WEB_AUTO_LINE_NOT_READY');
  consent = true;
  assert.equal((await request(`${ROOT}/lease`, { operationId, revision: 1,
    autoBudget: { previousBudgetMinor: 250_001, targetBudgetMinor: 300_100, rounding: 'ceil-baht' } })).body.error.code, 'CREATOR_WEB_POLICY_CHANGED');
  assert.equal((await request(`${ROOT}/lease`, { operationId, revision: 1, autoBudget })).status, 200);
  assert.equal(store.getCreatorWebPolicyState({ clientId: PPAN }).locked, true);
  assert.equal(store.claimCreatorWebAutoLineDelivery({ clientId: CLIENT, recipientUserId: OWNER, now: NOW }), null);
  assert.equal((await request(`${ROOT}/finish`, { operationId, outcome: 'APPLIED_VERIFIED' })).status, 200);
  assert.equal((await request(`${ROOT}/line-result/${operationId}`)).body.status, 'PENDING');
  const claim = store.claimCreatorWebAutoLineDelivery({ clientId: CLIENT, recipientUserId: OWNER, now: NOW });
  assert.match(claim.messageText, /^✅ @allmars77 — /);
  assert.equal((await request('/internal/automation/luckyandrich59/policy/line-result/' + operationId)).body.status, 'UNKNOWN');
  assert.equal((await request(`${ROOT}/check-failure-alert`, { incidentId: randomUUID(), advertiserName: 'Allmars77 LIVE',
    tiktokUsername: CLIENT, failedChecks: 10 })).body.status, 'PENDING');
  assert.equal((await request(`${ROOT}/recover-unknown`, {})).status, 404);
  assert.equal((await request('/internal/automation/ALLMARS77/policy')).status, 404);
  assert.equal(store.getCreatorWebPolicyState({ clientId: CLIENT }).policy.campaignCapMinor, 300_000);
  assert.equal(store.getCreatorWebPolicyState({ clientId: CLIENT }).policy.executionEnabled, false);
});
