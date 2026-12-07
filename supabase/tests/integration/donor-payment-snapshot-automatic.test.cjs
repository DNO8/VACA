'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, select, jsonb, digest, canonical: c } = f;
const dir = name => path.resolve(__dirname, '../../migrations', name);
const capture = (namespace, pool, txHash, opId, donor) =>
  `public.d1_capture_donor_payment('${namespace}','${pool}','${txHash}','${opId}','${donor}') - 'dbReadAt'`;
const record = (request, actor, snapshot) =>
  `public.d1_record_automatic_financial_observation(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;
const buildSnapshot = (db, p, issue, actor) => {
  const lookup = p.by('load_unsigned_transaction');
  const fee = p.by('load_issuance_fee_commitments');
  const history = db.json(select(`public.d1_load_transaction_history_state_automatic_core('${f.scope.namespace}','${actor}')`));
  const credit = db.json(select(`public.d1_load_operating_credit_state_automatic_core('${f.scope.namespace}','${actor}')`));
  const evidence = db.json(select(f.load(p.request, db.currentScope)), role);
  const anchor = evidence.anchor;
  const refund = issue.commitment.future_refund_fee_stroops;
  const required = String(20000000 + 100 + Number(refund));
  const creation = { kind: 'd1_pool_creation_evidence', revision: 1, namespace: lookup.namespace,
    network: 'TESTNET', pool: lookup.pool, firstLedger: history.first_ledger, anchor,
    creation: { transactionHash: c.hash(7), operationId: String(900000000001), operationIndex: 0,
      ledger: history.first_ledger, closedAt: db.at, funder: f.donor, startingBalanceStroops: '100000000' } };
  return {
    kind: 'd1_automatic_financial_snapshot', revision: 1,
    namespace: lookup.namespace, network: 'TESTNET', pool: lookup.pool,
    requestId: p.request, actor, anchor, observedAt: db.at, expiresAt: db.at + 30,
    preparation: lookup.reservation.intent.preparation_input,
    unsigned: { transactionHash: lookup.transaction.transaction_hash, reservation: lookup.reservation },
    feeInventory: fee.commitments, historyState: history, creditState: credit, creation,
    account: { pool: lookup.pool, networkPassphrase: 'Test SDF Network ; September 2015', anchor,
      baseFee: '100', baseReserve: '5000000', sequence: lookup.reservation.observed_account_sequence,
      lastModifiedLedger: anchor.sequence, native: { balance: '100000000', sellingLiabilities: '0' },
      issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } },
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
};

test('075 capture selects automatic observations beside the legacy array', async t => f.withDatabase(async db => {
  db.install();
  for (const name of ['071_d1_automatic_financial_validation.sql', '072_d1_automatic_financial_observations.sql',
      '073_d1_automatic_signed_transactions.sql', '074_d1_automatic_financial_observation_reader.sql',
      '075_d1_donor_payment_snapshot_automatic.sql']) {
    if (fs.existsSync(dir(name))) db.sql(fs.readFileSync(dir(name), 'utf8'));
  }
  const actor = db.currentScope.actor;
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 904);
  const snapshot = buildSnapshot(db, p, issue, actor);
  const observation = db.json(select(record(p.request, actor, snapshot)), role);
  const hash = observation.snapshot_hash;
  await t.test('capture carries the automatic member with exact captured receipt text', () => {
    const got = db.json(select(capture(f.scope.namespace, f.scope.pool, p.proof.transaction_hash, p.proof.operation_id, f.donor)), role);
    // 054's allocation rows are keyed by the nested donation_allocations.request_id.
    const alloc = got.allocations.find(a => a.donation_allocations && a.donation_allocations.request_id === p.request);
    assert.ok(alloc, 'allocation missing');
    assert.ok(Array.isArray(alloc.d1_automatic_financial_observations), 'automatic member missing');
    assert.equal(alloc.d1_automatic_financial_observations.length, 1);
    const row = alloc.d1_automatic_financial_observations[0];
    assert.equal(row.request_id, p.request);
    assert.equal(row.snapshot_hash, hash);
    // The receipt text hashes to the stored snapshot_hash over the original span.
    const parsed = JSON.parse(row.receipt);
    assert.equal(parsed.kind, 'd1_automatic_financial_observation');
    assert.equal(parsed.snapshot_hash, hash);
  });
  await t.test('capture without automatic rows keeps an empty automatic member and intact legacy shape', () => {
    const q = db.admit(85, 904, db.currentScope);
    db.advance(904, [q.payment], [q.op]);
    const got = db.json(select(capture(f.scope.namespace, f.scope.pool, q.proof.transaction_hash, q.proof.operation_id, f.donor)), role);
    const alloc = got.allocations.find(a => a.donation_allocations && a.donation_allocations.request_id === q.request);
    assert.ok(alloc, 'allocation missing');
    assert.deepEqual(alloc.d1_automatic_financial_observations, []);
    assert.ok(Array.isArray(alloc.d1_initial_financial_observations), 'legacy member must remain');
  });
  await t.test('ACL unchanged: service-role only capture', () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      assert.equal(db.command(`select ${capture(f.scope.namespace, f.scope.pool, p.proof.transaction_hash, p.proof.operation_id, f.donor)};`, by).status, 1);
    }
  });
}));
