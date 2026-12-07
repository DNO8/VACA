'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { remainderSnapshot, actor, admin, stranger, id, hash, lit } = require('../fixtures/automatic-refund-admission.cjs');
const { open, original, candidateRPC, candidate, noAge, canonicalHash, waitPast, jsonResult, oneWinner, includedOutcome } =
  require('../fixtures/remainder-no-age-evidence.cjs');

const numberError = 'invalid_remainder_money_number';
const shapeError = 'invalid_remainder_membership';
const windowError = 'remainder_money_window_conflict';

async function runContract(t, openFixture = open, group = 'all') {
  assert.ok(['all', 'validation', 'lifecycle'].includes(group), 'known component group');
  const { db, d } = await openFixture(t), n = 7, f = original(db, d, n);
  const record = (snapshot, who = actor, request = n) =>
    d.rpc('d1_record_remainder_financial_observation', request, who, ',' + lit(snapshot));
  const load = (digest, who = actor, request = n) =>
    d.rpc('d1_load_remainder_financial_observation', request, who, `,'${digest}'`);
  const sign = (digest, nonce = 807, who = actor, request = n) =>
    d.rpc('d1_claim_remainder_signing', request, who, `,'${digest}','${id(nonce)}'`);
  const send = (digest, nonce = 907, who = actor) =>
    d.rpc('d1_claim_remainder_submission_attempt', n, who, `,'${digest}','${id(nonce)}'`);
  function rejectSnapshot(snapshot, message, code = '22023', label = message) {
    const known = f.remainderHashes;
    // Include the proposed digest in the shared public-state comparison, even if absent.
    f.remainderHashes = [...new Set([...known, canonicalHash(db, snapshot)])];
    try { d.reject(record(snapshot), message, code); }
    catch (error) { throw new Error(label, { cause: error }); }
    finally { f.remainderHashes = known; }
  }

  t.diagnostic('preflight: original cutoff and fresh finite control');
  assert.ok(d.clock() < f.end, 'fixture did not reach the premature probe before confirmed+300');
  const lookupCandidate = d.rpc('d1_load_remainder_candidate', n, actor);
  assert.equal(db.json(lookupCandidate).candidate, null);
  d.reject(candidateRPC(db, d, f, f.end + 300), 'refund_deadline_not_reached', '22023');
  assert.equal(db.json(lookupCandidate).candidate, null);
  await waitPast(db, f.end);
  const c = candidate(db, d, f);
  const finite = remainderSnapshot(db, d, f, c), nullable = noAge(finite);
  const finiteHash = canonicalHash(db, finite), nullHash = canonicalHash(db, nullable);
  assert.notEqual(nullHash, finiteHash);
  f.remainderHashes = [finiteHash, nullHash];
  const legacy = db.json(record(finite));
  assert.equal(legacy.snapshot_hash, finiteHash);
  assert.deepEqual(legacy.snapshot, finite);
  assert.equal(db.json(load(nullHash)).observation, null);

  // While the primary capture ages in real time, seed the second (short-bound) request.
  const other = original(db, d, 8);
  await waitPast(db, finite.observedAt + 31);
  const now = d.clock();
  assert.ok(now - finite.observedAt > 30 && now - finite.funding.account.anchor.closedAt > 30);
  assert.ok(now >= finite.expiresAt && now < Number(c.valid_until));
  d.reject(record(finite), windowError, '23505');
  d.reject(sign(finiteHash), windowError, '23505');
  assert.deepEqual(db.json(load(finiteHash, admin)).observation, legacy);

  t.diagnostic('S34 RED target: exact same aged capture, changing only the three expiry fields to JSON null');
  const financial = jsonResult(db.raw(`set role service_role; ${record(nullable)}`), 'S34 aged explicit-null record RPC');
  assert.equal(financial.snapshot_hash, nullHash);
  assert.equal(financial.authorized_by, actor);
  assert.equal(financial.transaction_hash, c.transaction_hash);
  assert.deepEqual(financial.snapshot, nullable);
  const loadNull = load(nullHash, admin);
  assert.deepEqual(db.json(loadNull).observation, financial);
  assert.equal(db.json(load(nullHash, actor, other.n)).observation, null);
  const reordered = Object.fromEntries(Object.entries(nullable).reverse());
  reordered.funding = Object.fromEntries(Object.entries(nullable.funding).reverse());
  const beforeReplay = d.state();
  assert.deepEqual(db.json(record(reordered)), financial);
  assert.deepEqual(d.state(), beforeReplay);

  t.diagnostic('S35 common foreign-candidate observation binding');
  await waitPast(db, other.end);
  const short = candidate(db, d, other, 15);
  const shortSnapshot = noAge(remainderSnapshot(db, d, other, short));
  const shortHash = canonicalHash(db, shortSnapshot);
  other.remainderHashes = [shortHash];
  const shortReceipt = db.json(record(shortSnapshot, actor, other.n));
  assert.equal(shortReceipt.snapshot_hash, shortHash);

  if (group !== 'lifecycle') {
    t.diagnostic('S35 validation: exact shape, future/chronology, authorization and candidate expiry');
    for (const [field, inFunding, finiteValue, malformed] of [
      ['maximumAgeSeconds', true, 30, -1], ['expiresAt', true, finite.expiresAt, {}], ['expiresAt', false, finite.expiresAt, []],
    ]) {
      for (const [description, value, message] of [
        ['missing', undefined, shapeError], ['mixed', finiteValue, numberError],
        ['string-null', 'null', numberError], ['malformed', malformed, numberError],
      ]) {
        const bad = structuredClone(nullable), target = inFunding ? bad.funding : bad;
        if (value === undefined) delete target[field]; else target[field] = value;
        rejectSnapshot(bad, message, '22023', `${inFunding ? 'funding.' : ''}${field}: ${description}`);
      }
    }
    rejectSnapshot({ ...finite, funding: { ...finite.funding, maximumAgeSeconds: null } }, numberError);
    rejectSnapshot({ ...nullable, funding: { ...nullable.funding, extraExpiry: null } }, shapeError);
    rejectSnapshot({ ...nullable, funding: { ...nullable.funding, futureToleranceSeconds: 3 } }, numberError);
    const future = d.clock() + 60;
    rejectSnapshot({ ...nullable, observedAt: future, funding: { ...nullable.funding, startedAt: future, observedAt: future } }, windowError, '23505');
    rejectSnapshot({ ...nullable, funding: { ...nullable.funding, startedAt: nullable.observedAt + 1 } }, windowError, '23505');
    rejectSnapshot({ ...nullable, candidate: { ...c, valid_until: String(Number(c.valid_until) + 1) } }, 'remainder_membership_conflict', '23505');
    d.reject(record(nullable, stranger));
    d.reject(load(nullHash, stranger));
    d.reject(record(nullable), 'permission denied for function d1_record_remainder_financial_observation', '42501', 'anon');
    d.reject(sign(nullHash), 'permission denied for function d1_claim_remainder_signing', '42501', 'authenticated');
    d.reject(d.rpc('d1_record_refund_candidate', n, actor, `,'AQID','${hash(6000 + n)}'`), 'refund_lane_fence_conflict', '23505');

    await waitPast(db, Number(short.valid_until));
    // The unchanged early 043 principal guard rejects an already-expired transaction.
    d.reject(record(shortSnapshot, actor, other.n), 'remainder_money_principal_conflict', '23505');
    d.reject(sign(shortHash, 808, actor, other.n), 'remainder_money_principal_conflict', '23505');
    assert.deepEqual(db.json(load(shortHash, admin, other.n)).observation, shortReceipt);

    // Sibling issuance retains its finite receipt and cannot turn historical observation into fresh permission.
    const initialHash = db.json(d.rpc('d1_load_submission_attempt', n, admin)).attempt.snapshot_hash;
    const loadInitial = d.rpc('d1_load_initial_financial_observation', n, admin, `,'${initialHash}'`);
    const initial = db.json(loadInitial).observation;
    assert.equal(initial.snapshot.expiresAt, f.end);
    d.reject(d.rpc('d1_record_fresh_initial_financial_observation', n, admin, ',' + lit(initial.snapshot)), 'deadline_expired', '22023');
    assert.deepEqual(db.json(loadInitial).observation, initial);
  }
  if (group === 'validation') return;

  t.diagnostic('S34 durable lifecycle: competing claims, immutable receipts and outcome consumer');
  const signing = await oneWinner(db, 'noage_sign', 'invoked', 'claim', sign(nullHash), sign(nullHash, 809, admin));
  assert.equal(signing.claim.signing_nonce, id(807));
  assert.equal(signing.claim.financial_snapshot_hash, nullHash);
  assert.equal(signing.claim.authorized_by, actor);
  const envelope = createHash('sha256').update(Buffer.from('BAUG', 'base64')).digest('hex');
  const signedRPC = (nonce = 807, who = actor) => d.rpc('d1_record_signed_remainder', n, who,
    `,'${id(nonce)}','${nullHash}','BAUG','${envelope}'`);
  d.reject(signedRPC(809), 'remainder_signing_conflict', '23505');
  const signed = db.json(signedRPC());
  const journal = db.json(d.rpc('d1_load_remainder_signing_journal', n, admin));
  assert.deepEqual(journal.claim, signing.claim);
  assert.deepEqual(journal.transaction, signed);
  assert.equal(signed.envelope_sha256, envelope);
  assert.equal(signed.financial_snapshot_hash, nullHash);
  d.reject(send(finiteHash), windowError, '23505');
  d.reject(send(shortHash), 'remainder_signing_financial_conflict', '23505');
  const submission = await oneWinner(db, 'noage_send', 'claimed', 'attempt', send(nullHash), send(nullHash, 909, admin));
  const attempt = submission.attempt;
  assert.equal(attempt.attempt_id, id(907));
  assert.equal(attempt.signing_nonce, id(807));
  assert.equal(attempt.snapshot_hash, nullHash);
  assert.equal(attempt.envelope_sha256, envelope);
  assert.equal(attempt.authorized_by, actor);
  assert.equal(attempt.expires_at, null);
  assert.ok(Number.isSafeInteger(attempt.claimed_at) && attempt.claimed_at >= now && attempt.claimed_at < Number(c.valid_until));
  const loadSubmission = () => db.json(d.rpc('d1_load_remainder_submission_attempt', n, admin));
  assert.deepEqual(loadSubmission().attempt, attempt);
  const beforeInclusion = d.state();
  const historicalSend = { ...submission, claimed: false };
  assert.equal(db.json(sign(nullHash, 810, admin)).invoked, false);
  assert.deepEqual(db.json(signedRPC()), signed);
  assert.deepEqual(db.json(send(nullHash)), historicalSend);
  assert.deepEqual(db.json(send(hash(9999), 910, admin)), historicalSend);
  assert.deepEqual(d.state(), beforeInclusion);

  const { history, observed } = includedOutcome(db, d, f, c, signed);
  const outcomeRPC = who => d.rpc('d1_record_remainder_outcome', n, who, ',' + lit(observed) + ',' + lit(history));
  const loadOutcome = d.rpc('d1_load_remainder_outcome', n, admin);
  assert.equal(db.json(loadOutcome).outcome, null);
  d.reject(outcomeRPC(stranger));
  const outcome = db.json(outcomeRPC(actor));
  assert.equal(outcome.attempt_id, attempt.attempt_id);
  assert.equal(outcome.signing_nonce, attempt.signing_nonce);
  assert.equal(outcome.envelope_sha256, envelope);
  assert.deepEqual(outcome.observed_outcome, observed);
  assert.deepEqual(outcome.history_state, history);
  const final = d.state();
  assert.deepEqual(db.json(outcomeRPC(admin)), outcome);
  assert.deepEqual(db.json(loadOutcome).outcome, outcome);
  assert.deepEqual(loadSubmission().attempt, attempt);
  assert.deepEqual(db.json(loadNull).observation, financial);
  assert.deepEqual(db.json(load(finiteHash, admin)).observation, legacy);
  d.reject(record(nullable), 'remainder_membership_conflict', '23505');
  db.sql(`delete from public.d1_refund_service_scopes where actor='${actor}' and namespace='${id(100 + n)}';`, null);
  try {
    for (const q of [load(nullHash), sign(nullHash), send(nullHash), outcomeRPC(actor)]) d.reject(q);
  } finally { d.enroll(n); }
  assert.deepEqual(d.state(), final);
}

// The native owned runner injects only database acquisition; all assertions remain shared.
if (require.main === module) {
  test('S35 SQL: explicit-null validation preserves finite, transaction and authorization bounds',
    t => runContract(t, open, 'validation'));
  test('S35 SQL: aged explicit-null evidence preserves durable lifecycle and replay',
    t => runContract(t, open, 'lifecycle'));
}
module.exports = { runContract };
