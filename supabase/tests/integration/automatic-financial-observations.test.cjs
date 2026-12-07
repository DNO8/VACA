'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, select, jsonb, digest, canonical: c } = f;
const dir = name => path.resolve(__dirname, '../../migrations', name);
const recordName = 'd1_record_automatic_financial_observation';
const record = (request, actor, snapshot) =>
  `public.${recordName}(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;
const fresh = (request, actor, snapshot) =>
  `public.d1_record_fresh_automatic_financial_observation(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;
const unavailable = 'automatic_financial_observation_unavailable';
const denied = 'unauthorized_issuance_service_scope';
const legacyFresh = (request, actor, snapshot) =>
  `public.d1_record_fresh_initial_financial_observation(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;

// Retained 070 suite: legacy journal regression under the same process.
require('./automatic-successor-evidence.test.cjs');

test('072 dormant automatic financial persistence', async t => f.withDatabase(async db => {
  db.install();
  for (const name of ['071_d1_automatic_financial_validation.sql', '072_d1_automatic_financial_observations.sql']) {
    if (fs.existsSync(dir(name))) db.sql(fs.readFileSync(dir(name), 'utf8'));
  }
  const actor = db.currentScope.actor;
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 903);
  const lookup = p.by('load_unsigned_transaction');
  const fee = p.by('load_issuance_fee_commitments');
  const history = db.json(select(`public.d1_load_transaction_history_state_automatic_core('${f.scope.namespace}','${actor}')`));
  const credit = db.json(select(`public.d1_load_operating_credit_state_automatic_core('${f.scope.namespace}','${actor}')`));
  const evidence = db.json(select(f.load(p.request, db.currentScope)), role);
  const input = db.json(select(`(select input from public.d1_preparations where request_id = ${c.text(p.request)})`));
  const anchor = evidence.anchor;
  const refund = issue.commitment.future_refund_fee_stroops;
  const required = String(20000000 + 100 + Number(refund));
  const firstLedger = history.first_ledger;
  const creation = { kind: 'd1_pool_creation_evidence', revision: 1, namespace: lookup.namespace,
    network: 'TESTNET', pool: lookup.pool, firstLedger,
    anchor,
    creation: { transactionHash: c.hash(7), operationId: String(900000000001), operationIndex: 0,
      ledger: firstLedger, closedAt: db.at, funder: f.donor, startingBalanceStroops: '100000000' } };
  const snapshot = {
    kind: 'd1_automatic_financial_snapshot', revision: 1,
    namespace: lookup.namespace, network: 'TESTNET', pool: lookup.pool,
    requestId: p.request, actor, anchor, observedAt: db.at, expiresAt: db.at + 30,
    preparation: lookup.reservation.intent.preparation_input,
    unsigned: { transactionHash: lookup.transaction.transaction_hash, reservation: lookup.reservation },
    feeInventory: fee.commitments, historyState: history, creditState: credit, creation,
    account: { pool: lookup.pool, networkPassphrase: 'Test SDF Network ; September 2015', anchor,
      baseFee: '100', baseReserve: '5000000', sequence: lookup.reservation.observed_account_sequence,
      lastModifiedLedger: anchor.sequence,
      native: { balance: '100000000', sellingLiabilities: '0' }, issuedBalances: [],
      account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } },
    successorEvidence: { revision: 1, evidenceHash: evidence.evidence_hash, entryCount: evidence.entry_count },
    principalByAsset: [{ asset: { type: 'native' }, grossStroops: '20000000', dischargedStroops: '0', netStroops: '20000000' }],
    fees: { approvedOperatingCreditStroops: '50000000', actualPoolFeesStroops: '0',
      unissuedRefundOperationIds: [], unissuedRefundHoldStroops: '0', priorRefundHolds: [], priorRefundHoldStroops: '0',
      currentIssuanceFeeStroops: '100', currentRefundHoldStroops: refund },
    budget: { currentMinimum: '10000000', otherFutureFees: '0', newClaimantReserve: '10000000',
      transactionFee: '100', newFutureRefundFee: refund, requiredOperating: required,
      teamCap: '50000000', physicalCap: '80000000', availableOperating: '50000000',
      remainingOperating: String(50000000 - Number(required)) }
  };
  const stable = () => db.state(p);
  const reject = (q, code, message, by = role, prefix = '', tags = '') => {
    const before = stable();
    const actual = db.command(prefix + f.expectState(q, code), by);
    assert.equal(stable(), before, 'observed public state changed');
    assert.deepEqual(actual, { status: 1, stdout: 'SET\n' + tags, stderr: `ERROR:  ${message}\n` });
  };
  const bad = (change, message = unavailable) => { const x = structuredClone(snapshot); change(x); reject(record(p.request, actor, x), '22023', message); };

  await t.test('exact receipt, replay and fresh authorization', () => {
    const expectedHash = db.sql(select(digest(jsonb(snapshot))));
    const first = db.json(select(record(p.request, actor, snapshot)), role);
    assert.deepEqual(Object.keys(first).sort(), ['authorized_by', 'kind', 'namespace', 'network', 'pool',
      'request_id', 'revision', 'snapshot', 'snapshot_hash', 'transaction_hash'].sort());
    assert.equal(first.kind, 'd1_automatic_financial_observation');
    assert.equal(first.snapshot_hash, expectedHash);
    assert.deepEqual(first.snapshot, snapshot);
    assert.deepEqual(db.json(select(record(p.request, actor, snapshot)), role), first); // Replay never refreshes.
    const receipt = db.json(select(fresh(p.request, actor, snapshot)), role);
    assert.deepEqual(Object.keys(receipt).sort(), ['authorized_by', 'expires_at', 'kind', 'namespace', 'network',
      'observation', 'pool', 'request_id', 'revision', 'snapshot_hash', 'transaction_hash', 'validated_at'].sort());
    assert.equal(receipt.kind, 'd1_fresh_automatic_financial_observation');
    assert.equal(receipt.expires_at, snapshot.expiresAt);
    assert.deepEqual(receipt.observation, first);
    assert.ok(Number.isInteger(receipt.validated_at) && receipt.validated_at >= db.at && receipt.validated_at <= db.at + 60);
    // Fresh must revalidate, never bless a tampered body through replay.
    const tampered = structuredClone(snapshot); tampered.successorEvidence.evidenceHash = 'f'.repeat(64);
    reject(fresh(p.request, actor, tampered), '22023', unavailable);
  });
  await t.test('shape, identity and live bindings fail closed', () => {
    bad(x => { x.kind = 'd1_initial_financial_snapshot'; });
    bad(x => { x.extra = true; });
    bad(x => { delete x.creation; });
    bad(x => { x.actor = c.key(74); });
    bad(x => { x.requestId = f.id(999); });
    bad(x => { x.anchor = { ...x.anchor, sequence: x.anchor.sequence + 1 }; });
    bad(x => { x.successorEvidence.evidenceHash = 'f'.repeat(64); });
    bad(x => { x.successorEvidence.entryCount = x.successorEvidence.entryCount + 1; });
    bad(x => { x.feeInventory = []; });
    bad(x => { x.preparation = {}; });
    bad(x => { x.unsigned = { transactionHash: 'f'.repeat(64), reservation: x.unsigned.reservation }; });
    bad(x => { x.historyState = { ...x.historyState, coverage_complete: false }; });
    bad(x => { x.creditState = {}; });
    bad(x => { x.account = { ...x.account, sequence: '2' }; });
    bad(x => { x.creation = { kind: 'not_a_creation_dto', revision: 9, firstLedger: 1 }; });
    bad(x => { x.creation = { ...x.creation, namespace: f.id(999) }; });
    bad(x => { x.creation = { ...x.creation, firstLedger: x.creation.firstLedger + 1 }; });
    bad(x => { x.creation = { ...x.creation, anchor: { ...x.creation.anchor, sequence: 1 } }; });
    bad(x => { x.creation.creation.funder = 'GBADFUNDER'; });
    bad(x => { x.creation.creation.startingBalanceStroops = '0'; });
    bad(x => { x.observedAt = String(x.observedAt); });
    bad(x => { x.expiresAt = x.expiresAt + 0.5; });
    bad(x => { x.budget = { ...x.budget, requiredOperating: String(Number(x.budget.requiredOperating) + 1) }; },
      'automatic_financial_snapshot_unavailable');
  });
  await t.test('timestamp bounds and isolation', () => {
    bad(x => { x.observedAt = x.anchor.closedAt - 10; }); // Before anchor closedAt - 2.
    bad(x => { x.observedAt = db.confirm(-5); }); // After now + 2.
    bad(x => { x.expiresAt = x.anchor.closedAt + 31; }); // Beyond anchor closedAt + 30.
    bad(x => { x.expiresAt = db.at; }); // Not after observedAt.
    reject(record(p.request, actor, snapshot), '25000', 'automatic_financial_observation_isolation_required',
      role, 'begin isolation level repeatable read;', 'BEGIN\n');
  });
  await t.test('one financial truth per request; conflicting snapshot hash rejected', () => {
    const other = structuredClone(snapshot); other.expiresAt = db.at + 29;
    reject(record(p.request, actor, other), '23505', 'automatic_financial_observation_conflict');
  });
  await t.test('revoked actor never obtains freshness from stored replay', () => {
    db.sql(f.changeScope('revoke', db.currentScope));
    reject(fresh(p.request, actor, snapshot), '42501', denied);
    // Historical record replay alone stays available as evidence, never fresh.
    const replayed = db.json(select(record(p.request, actor, snapshot)), role);
    assert.equal(replayed.snapshot_hash, db.sql(select(digest(jsonb(snapshot)))));
    db.sql(f.changeScope('enroll', db.currentScope));
  });
  await t.test('service-scope-only execution', () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      reject(record(p.request, actor, snapshot), '42501', `permission denied for function ${recordName}`, by);
    }
  });
  await t.test('legacy fresh contract fenced to legacy kinds, legacy path intact', () => {
    // The genuine legacy snapshot for this request still reaches freshness.
    const legacy = db.json(select(legacyFresh(p.request, c.admin, issue.snapshot)), role);
    assert.equal(legacy.kind, 'd1_fresh_initial_financial_observation');
    assert.deepEqual(legacy.observation.snapshot, issue.snapshot);
    // Submitted automatic kind is fenced before any store lookup.
    reject(legacyFresh(p.request, actor, snapshot), '22023', 'invalid_initial_financial_observation');
    // Seeded automatic body under the legacy hash: only the saved-body fence
    // can stop 028's replay return from minting freshness.
    const legacyHash = db.sql(select(digest(jsonb(issue.snapshot))));
    const seeded = { kind: 'd1_automatic_financial_observation', revision: 1, namespace: snapshot.namespace,
      pool: snapshot.pool, network: 'TESTNET', request_id: p.request,
      transaction_hash: snapshot.unsigned.transactionHash, authorized_by: c.admin,
      snapshot_hash: legacyHash, snapshot };
    db.sql(`insert into public.d1_initial_financial_observations values ('${p.request}','${legacyHash}',${jsonb(seeded)})
      on conflict (request_id, snapshot_hash) do update set receipt = ${jsonb(seeded)};`);
    reject(legacyFresh(p.request, c.admin, issue.snapshot), '23505', 'initial_financial_observation_conflict');
  });
}));
