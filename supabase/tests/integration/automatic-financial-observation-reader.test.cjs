'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const { createHash } = require('node:crypto');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, select, jsonb, digest, canonical: c } = f;
const dir = name => path.resolve(__dirname, '../../migrations', name);
const loadName = 'd1_load_automatic_financial_observation';
const load = (request, actor, hash) =>
  `public.${loadName}(${c.text(request)},${c.text(actor)},${c.text(hash)})`;
const record = (request, actor, snapshot) =>
  `public.d1_record_automatic_financial_observation(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;
const xdr = 'AQID';

function buildSnapshot(db, p, issue, actor) {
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
}

test('074 automatic financial historical observation reader', async t => f.withDatabase(async db => {
  db.install();
  for (const name of ['071_d1_automatic_financial_validation.sql', '072_d1_automatic_financial_observations.sql',
      '073_d1_automatic_signed_transactions.sql', '074_d1_automatic_financial_observation_reader.sql']) {
    if (fs.existsSync(dir(name))) db.sql(fs.readFileSync(dir(name), 'utf8'));
  }
  const actor = db.currentScope.actor;
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 904);
  const snapshot = buildSnapshot(db, p, issue, actor);
  const observation = db.json(select(record(p.request, actor, snapshot)), role);
  const hash = observation.snapshot_hash;
  const stable = () => db.state(p);
  const reject = (q, code, message, by = role, prefix = '', tags = '') => {
    const before = stable();
    const actual = db.command(prefix + f.expectState(q, code), by);
    assert.equal(stable(), before, 'observed public state changed');
    assert.deepEqual(actual, { status: 1, stdout: 'SET\n' + tags, stderr: `ERROR:  ${message}\n` });
  };
  await t.test('exact lookup envelope, historical evidence never fresh', () => {
    const got = db.json(select(load(p.request, actor, hash)), role);
    assert.deepEqual(Object.keys(got).sort(), ['kind', 'network', 'observation', 'namespace',
      'pool', 'request_id', 'revision', 'snapshot_hash', 'transaction_hash'].sort());
    assert.equal(got.kind, 'd1_automatic_financial_observation_lookup');
    assert.equal(got.snapshot_hash, hash);
    assert.deepEqual(got.observation, observation);
    // Replay is identical historical evidence.
    assert.deepEqual(db.json(select(load(p.request, actor, hash)), role), got);
  });
  await t.test('unknown request or hash fails closed', () => {
    // Unknown request: the automatic core authenticates the actor/pool binding
    // first, so an absent preparation fails closed as unauthorized (42501),
    // mirroring 018/028's admin-gated behaviour for foreign requests.
    reject(load(f.id(999), actor, hash), '42501', 'unauthorized_admin_wallet');
    reject(load(p.request, actor, 'f'.repeat(64)), '22023', 'd1_automatic_financial_observation_not_found');
    reject(load(p.request, actor, 'nothash'), '22023', 'invalid_automatic_financial_observation_lookup');
  });
  await t.test('revoked actor is denied; evidence reads require live membership', () => {
    db.sql(f.changeScope('revoke', db.currentScope));
    // Like 070: live membership gates even historical provenance (fail-closed).
    reject(load(p.request, actor, hash), '42501', 'unauthorized_issuance_service_scope');
    db.sql(f.changeScope('enroll', db.currentScope));
  });
  await t.test('ACL denials', () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      reject(load(p.request, actor, hash), '42501', `permission denied for function ${loadName}`, by);
    }
  });
}));
