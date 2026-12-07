'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const { createHash } = require('node:crypto');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, select, jsonb, digest, canonical: c } = f;
const dir = name => path.resolve(__dirname, '../../migrations', name);
const signName = 'd1_record_automatic_signed_transaction';
const claimName = 'd1_claim_automatic_submission_attempt';
const xdr = 'AQID';
const envelope = createHash('sha256').update(Buffer.from(xdr, 'base64')).digest('hex');
const sign = (request, actor, hash, bytes = xdr) =>
  `public.${signName}(${c.text(request)},${c.text(actor)},${c.text(hash)},${c.text(bytes)})`;
const claim = (request, actor, hash, attempt) =>
  `public.${claimName}(${c.text(request)},${c.text(actor)},${c.text(hash)},${c.text(attempt)})`;
const record = (request, actor, snapshot) =>
  `public.d1_record_automatic_financial_observation(${c.text(request)},${c.text(actor)},${jsonb(snapshot)})`;
const denied = 'unauthorized_issuance_service_scope';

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

test('073 automatic signed transactions and one-shot claims', async t => f.withDatabase(async db => {
  db.install();
  for (const name of ['071_d1_automatic_financial_validation.sql', '072_d1_automatic_financial_observations.sql',
      '073_d1_automatic_signed_transactions.sql']) {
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

  await t.test('record signed: exact receipt, envelope hash, replay and conflicts', () => {
    const first = db.json(select(sign(p.request, actor, hash)), role);
    assert.deepEqual(Object.keys(first).sort(), ['authorized_by', 'envelope_hash', 'kind', 'namespace',
      'network', 'pool', 'request_id', 'reservation', 'revision', 'signed_xdr', 'snapshot_hash',
      'transaction_hash'].sort());
    assert.equal(first.kind, 'd1_automatic_signed_transaction_journal');
    assert.equal(first.envelope_hash, envelope);
    assert.equal(first.snapshot_hash, hash);
    assert.deepEqual(first.reservation, snapshot.unsigned.reservation);
    assert.deepEqual(db.json(select(sign(p.request, actor, hash)), role), first);
    reject(sign(p.request, actor, hash, 'AQIE'), '23505', 'automatic_signed_transaction_conflict');
    reject(sign(p.request, actor, hash, 'A QID'), '22023', 'invalid_signed_transaction');
    reject(sign(p.request, actor, hash, 'a'), '22023', 'invalid_signed_transaction');
  });
  await t.test('load signed transaction', () => {
    const loaded = db.json(select(`public.d1_load_automatic_signed_transaction(${c.text(p.request)},${c.text(actor)})`), role);
    assert.equal(loaded.kind, 'd1_automatic_signed_transaction_lookup');
    assert.equal(loaded.transaction.snapshot_hash, hash);
    assert.equal(loaded.transaction.envelope_hash, envelope);
  });
  await t.test('one-shot claim: first true, replay never rearm, hash mismatch conflict', () => {
    const attempt = f.id(90);
    const claimed = db.json(select(claim(p.request, actor, hash, attempt)), role);
    assert.equal(claimed.kind, 'd1_automatic_submission_claim');
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.attempt.attempt_id, attempt);
    assert.equal(claimed.attempt.envelope_hash, envelope);
    const replay = db.json(select(claim(p.request, actor, hash, attempt)), role);
    assert.equal(replay.claimed, false);
    assert.deepEqual(replay.attempt, claimed.attempt);
    // Any later attempt acknowledges only the original row; never rearm,
    // even with a different attempt id or an unknown snapshot hash.
    for (const attempt2 of [f.id(91), f.id(92)]) {
      const other = db.json(select(claim(p.request, actor, hash, attempt2)), role);
      assert.equal(other.claimed, false);
      assert.deepEqual(other.attempt, claimed.attempt);
    }
    const unknown = db.json(select(claim(p.request, actor, 'f'.repeat(64), f.id(93))), role);
    assert.equal(unknown.claimed, false);
    assert.deepEqual(unknown.attempt, claimed.attempt);
  });
  await t.test('signed requires live scope; revoked actor denied even on replay', () => {
    db.sql(f.changeScope('revoke', db.currentScope));
    reject(sign(p.request, actor, hash), '42501', denied);
    reject(claim(p.request, actor, hash, f.id(94)), '42501', denied);
    db.sql(f.changeScope('enroll', db.currentScope));
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      reject(sign(p.request, actor, hash), '42501', `permission denied for function ${signName}`, by);
      reject(claim(p.request, actor, hash, f.id(95)), '42501', `permission denied for function ${claimName}`, by);
    }
  });
  await t.test('isolation required on new writes', () => {
    // Legacy chain (sign/claim/outcome/retire) frees the namespace for a
    // second sequence: sign at the pre-advance checkpoint, ingest at 905,
    // retire at 905, then a second admission and build.
    db.signFirst(issue);
    db.advance(905, [issue.record]);
    db.json(select(db.outcome(issue, '00000000' + c.hash(82))), role);
    db.json(select(db.retire(issue, 905)), role);
    const q = db.admit(85, 905, db.currentScope);
    const issue2 = db.build(q, 86, 3, 906, 'BAUG');
    const qsnap = buildSnapshot(db, q, issue2, actor);
    const qhash = db.json(select(record(q.request, actor, qsnap)), role).snapshot_hash;
    reject(sign(q.request, actor, qhash), '25000', 'automatic_signed_transaction_isolation_required',
      role, 'begin isolation level repeatable read;', 'BEGIN\n');
    // A signed row under repeatable read still replays as evidence.
    db.json(select(sign(q.request, actor, qhash)), role);
    assert.equal(db.command(`begin isolation level repeatable read; select ${sign(q.request, actor, qhash)}; commit;`, role).status, 0);
    reject(claim(q.request, actor, qhash, f.id(96)), '25000', 'automatic_submission_attempt_isolation_required',
      role, 'begin isolation level repeatable read;', 'BEGIN\n');
  });
  await t.test('legacy sign/claim path unchanged for genuine legacy snapshot', () => {
    // signFirst already recorded the legacy observation/signed row in the
    // isolation subtest; verify replay and the never-rearm claim here.
    const legacyHash = db.sql(select(digest(jsonb(issue.snapshot))));
    const legacy = db.json(select(`public.d1_record_signed_transaction(${c.text(p.request)},${c.text(c.admin)},${c.text(legacyHash)},${c.text(xdr)})`), role);
    assert.equal(legacy.kind, 'd1_signed_transaction_journal');
    assert.equal(legacy.snapshot_hash, legacyHash);
    const legacyClaim = db.json(select(`public.d1_claim_submission_attempt(${c.text(p.request)},${c.text(c.admin)},${c.text(legacyHash)},${c.text(f.id(97))})`), role);
    assert.equal(legacyClaim.claimed, false); // signFirst already claimed.
    assert.equal(legacyClaim.attempt.request_id, p.request);
    assert.equal(legacyClaim.attempt.snapshot_hash, legacyHash);
  });
}));
