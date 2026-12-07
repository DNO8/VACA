'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, select, jsonb, canonical: c } = f;

function install(db, cutover = true) {
  const migrate = name => db.sql(fs.readFileSync(path.resolve(__dirname, '../../migrations', name), 'utf8'));
  migrate('068_d1_issuance_observer_admission.sql');
  migrate('069_d1_issuance_observer_work.sql');
  db.install();
  for (const name of ['071_d1_automatic_financial_validation.sql', '072_d1_automatic_financial_observations.sql',
    '073_d1_automatic_signed_transactions.sql', '074_d1_automatic_financial_observation_reader.sql',
    '075_d1_donor_payment_snapshot_automatic.sql']) migrate(name);
  if (cutover) migrate('076_d1_automatic_shared_issuance_journals.sql');
}

function automaticSnapshot(db, p, issue) {
  const lookup = p.by('load_unsigned_transaction'), history = p.by('load_transaction_history_state');
  const evidence = db.json(select(f.load(p.request, db.currentScope)), role);
  const { anchor } = evidence, { namespace, pool, reservation } = lookup;
  const refund = issue.commitment.future_refund_fee_stroops;
  const required = 20000000 + 100 + Number(refund);
  return {
    kind: 'd1_automatic_financial_snapshot', revision: 1, namespace, network: 'TESTNET', pool,
    requestId: p.request, actor: p.scope.actor, anchor, observedAt: db.at, expiresAt: db.at + 30,
    preparation: reservation.intent.preparation_input,
    unsigned: { transactionHash: lookup.transaction.transaction_hash, reservation },
    feeInventory: p.by('load_issuance_fee_commitments').commitments,
    historyState: history, creditState: p.by('load_operating_credit_state'),
    creation: { kind: 'd1_pool_creation_evidence', revision: 1, namespace, network: 'TESTNET', pool,
      firstLedger: history.first_ledger, anchor,
      creation: { transactionHash: c.hash(7), operationId: '900000000001', operationIndex: 0,
        ledger: history.first_ledger, closedAt: db.at, funder: f.donor, startingBalanceStroops: '100000000' } },
    account: { pool, networkPassphrase: 'Test SDF Network ; September 2015', anchor,
      baseFee: '100', baseReserve: '5000000', sequence: reservation.observed_account_sequence,
      lastModifiedLedger: anchor.sequence, native: { balance: '100000000', sellingLiabilities: '0' },
      issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } },
    successorEvidence: { revision: 1, evidenceHash: evidence.evidence_hash, entryCount: evidence.entry_count },
    principalByAsset: [{ asset: { type: 'native' }, grossStroops: '20000000', dischargedStroops: '0', netStroops: '20000000' }],
    fees: { approvedOperatingCreditStroops: '50000000', actualPoolFeesStroops: '0',
      unissuedRefundOperationIds: [], unissuedRefundHoldStroops: '0', priorRefundHolds: [], priorRefundHoldStroops: '0',
      currentIssuanceFeeStroops: '100', currentRefundHoldStroops: refund },
    budget: { currentMinimum: '10000000', otherFutureFees: '0', newClaimantReserve: '10000000', transactionFee: '100',
      newFutureRefundFee: refund, requiredOperating: String(required), teamCap: '50000000', physicalCap: '80000000',
      availableOperating: '50000000', remainingOperating: String(50000000 - required) },
  };
}

test('076 commits distinct signing and claim observations to the shared outcome chain', () => f.withDatabase(async db => {
  install(db);
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 904);
  const args = [p.request, p.scope.actor].map(c.text).join(',');
  const auto = (name, tail = '') => `public.d1_${name}(${args}${tail})`;
  const read = sql => db.json(select(sql), role);
  const record = snapshot => read(auto('record_fresh_automatic_financial_observation', ',' + jsonb(snapshot))).observation;
  const snapshot = automaticSnapshot(db, p, issue);
  const a = record(snapshot);
  const signed = read(auto('record_automatic_signed_transaction', `,${c.text(a.snapshot_hash)},${c.text(issue.bytes)}`));
  const b = record({ ...snapshot, expiresAt: snapshot.expiresAt - 1 });
  assert.notEqual(a.snapshot_hash, b.snapshot_hash);
  const claim = (hash, nonce) => auto('claim_automatic_submission_attempt', `,${c.text(hash)},${c.text(nonce)}`);
  const winner = read(claim(b.snapshot_hash, issue.attempt));
  assert.deepEqual(winner, { kind: 'd1_automatic_submission_claim', revision: 1, claimed: true,
    attempt: { kind: 'd1_automatic_submission_attempt', revision: 1, request_id: p.request,
      namespace: p.scope.namespace, pool: p.scope.pool, network: 'TESTNET', authorized_by: p.scope.actor,
      reservation: issue.reservation, transaction_hash: issue.record.transactionHash, envelope_hash: issue.envelope,
      snapshot_hash: b.snapshot_hash, attempt_id: issue.attempt, claimed_at: winner.attempt.claimed_at } });
  assert.ok(Number.isSafeInteger(winner.attempt.claimed_at) && winner.attempt.claimed_at < b.snapshot.expiresAt);
  assert.deepEqual(read(claim(a.snapshot_hash, f.id(83))), { ...winner, claimed: false });
  assert.equal(signed.kind, 'd1_automatic_signed_transaction_journal');
  assert.equal(signed.snapshot_hash, a.snapshot_hash);
  assert.equal(signed.envelope_hash, issue.envelope);
  assert.deepEqual(p.by('load_signed_transaction').transaction, signed);
  assert.deepEqual(p.by('load_submission_attempt').attempt, winner.attempt);
  assert.deepEqual(read(auto('load_automatic_signed_transaction')).transaction, signed);
  assert.deepEqual(read(auto('load_automatic_submission_attempt')).attempt, winner.attempt);
  for (const receipt of [a, b]) {
    assert.deepEqual(p.by('load_initial_financial_observation', { p_snapshot_hash: receipt.snapshot_hash }).observation, receipt);
    assert.deepEqual(read(auto('load_automatic_financial_observation', ',' + c.text(receipt.snapshot_hash))).observation, receipt);
  }
  const rejectUnchanged = sql => {
    const before = db.state(p);
    assert.deepEqual(db.command(f.expectState(sql, '23505'), role), {
      status: 1, stdout: 'SET\n', stderr: 'ERROR:  issuance_journal_lane_conflict\n',
    });
    assert.equal(db.state(p), before);
    assert.deepEqual(p.by('load_submission_attempt').attempt, winner.attempt);
  };
  const adminArgs = [p.request, c.admin].map(c.text).join(',');
  rejectUnchanged(`public.d1_record_initial_financial_observation(${adminArgs},${jsonb(issue.snapshot)})`);
  rejectUnchanged(p.call('record_fresh_initial_financial_observation', { p_snapshot: issue.snapshot }));
  rejectUnchanged(p.call('record_signed_transaction', { p_snapshot_hash: a.snapshot_hash, p_signed_xdr: issue.bytes }));
  rejectUnchanged(`public.d1_claim_submission_attempt(${adminArgs},${c.text(b.snapshot_hash)},${c.text(f.id(84))})`);
  rejectUnchanged(p.call('claim_submission_attempt', { p_snapshot_hash: b.snapshot_hash, p_attempt_id: f.id(85) }));

  const captureArgs = [p.scope.namespace, p.scope.pool, p.proof.transaction_hash, p.proof.operation_id, f.donor].map(c.text).join(',');
  const [allocation] = read(`public.d1_capture_donor_payment(${captureArgs})`).allocations;
  assert.deepEqual(allocation.d1_initial_financial_observations, []);
  const automaticRows = allocation.d1_automatic_financial_observations;
  assert.equal(automaticRows.length, 2);
  for (const receipt of [a, b]) {
    const row = automaticRows.find(r => r.snapshot_hash === receipt.snapshot_hash);
    assert.deepEqual(row, { request_id: p.request, snapshot_hash: receipt.snapshot_hash,
      receipt: db.sql(select(`${jsonb(receipt)}::text`)) });
  }
  assert.equal(p.by('load_issuance_outcome').outcome, null);
  db.advance(905, [issue.record]);
  const outcome = read(db.outcome(issue, '00000000' + c.hash(82)));
  assert.equal(outcome.attempt_id, issue.attempt);
  assert.equal(outcome.envelope_hash, issue.envelope);
  assert.deepEqual(p.by('load_issuance_outcome').outcome, outcome);
  const retirement = read(db.retire(issue, 905));
  assert.equal(retirement.attempt_id, issue.attempt);
  assert.deepEqual(read(f.loadRpc(p.request, p.scope)), retirement);
}));

test('076 preserves a genuine legacy shared observation, signing and claim replay', () => f.withDatabase(async db => {
  install(db);
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 904);
  db.signFirst(issue);
  const hash = issue.signed.snapshot_hash;
  assert.equal(issue.signed.kind, 'd1_signed_transaction_journal');
  assert.equal(issue.claim.kind, 'd1_submission_attempt');
  assert.equal(p.by('load_initial_financial_observation', { p_snapshot_hash: hash }).observation.kind,
    'd1_initial_financial_observation');
  assert.deepEqual(p.by('record_signed_transaction', { p_snapshot_hash: hash, p_signed_xdr: issue.bytes }), issue.signed);
  assert.deepEqual(p.by('claim_submission_attempt', { p_snapshot_hash: hash, p_attempt_id: f.id(87) }), {
    kind: 'd1_submission_claim', revision: 1, claimed: false, attempt: issue.claim,
  });
  const captureArgs = [p.scope.namespace, p.scope.pool, p.proof.transaction_hash, p.proof.operation_id, f.donor].map(c.text).join(',');
  const [allocation] = db.json(select(`public.d1_capture_donor_payment(${captureArgs})`), role).allocations;
  assert.deepEqual(allocation.d1_automatic_financial_observations, []);
  assert.deepEqual(allocation.d1_initial_financial_observations.map(row => row.snapshot_hash), [hash]);
  db.advance(905, [issue.record]);
  const outcome = db.json(select(db.outcome(issue, '00000000' + c.hash(82))), role);
  assert.equal(outcome.attempt_id, issue.attempt);
  assert.deepEqual(p.by('load_issuance_outcome').outcome, outcome);
  const retirement = db.json(select(db.retire(issue, 905)), role);
  assert.equal(retirement.attempt_id, issue.attempt);
  assert.deepEqual(db.json(select(f.loadRpc(p.request, p.scope)), role), retirement);
}));

test('076 preserves exact public legacy replay output across the cutover', () => f.withDatabase(async db => {
  install(db, false);
  const p = db.admit(81, 903, db.currentScope);
  db.advance(903, [p.payment], [p.op]);
  const issue = db.build(p, 82, 2, 904);
  db.signFirst(issue);
  const commands = [
    p.call('load_initial_financial_observation', { p_snapshot_hash: issue.signed.snapshot_hash }),
    p.call('load_signed_transaction'),
    p.call('load_submission_attempt'),
    p.call('record_signed_transaction', { p_snapshot_hash: issue.signed.snapshot_hash, p_signed_xdr: issue.bytes }),
    p.call('claim_submission_attempt', { p_snapshot_hash: issue.signed.snapshot_hash, p_attempt_id: f.id(87) }),
  ].map(call => select(call));
  const before = commands.map(sql => db.command(sql, role));
  for (const result of before) {
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.startsWith('SET\n'));
  }
  const state = db.state(p);
  db.sql(fs.readFileSync(path.resolve(__dirname, '../../migrations/076_d1_automatic_shared_issuance_journals.sql'), 'utf8'));
  assert.deepEqual(commands.map(sql => db.command(sql, role)), before,
    'legacy stdout, stderr and exit code must remain byte-for-byte stable');
  assert.equal(db.state(p), state);
  assert.deepEqual(p.by('load_signed_transaction').transaction, issue.signed);
  assert.deepEqual(p.by('load_submission_attempt').attempt, issue.claim);
}));
