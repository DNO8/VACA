'use strict';

// SQL component fixture only. AQID/BAUG are opaque bytes, not SDK or chain evidence.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { isolated, domain, actor, admin, id, hash, key, lit, iso } = require('./automatic-refund-admission.cjs');

async function open(t) {
  const db = await isolated(t, 58);
  const name = '077_d1_remainder_no_age_evidence.sql';
  const path = join(__dirname, '../../migrations', name);
  assert.ok(lstatSync(path).isFile());
  db.apply(name, readFileSync(path, 'utf8'));
  return { db, d: domain(db) };
}

function original(db, d, n) {
  const f = d.seed(n, admin, { rich: true });
  d.enroll(n);
  db.json(d.rpc('d1_record_beneficiary_claim', n, actor, ',' + lit(d.acquisition(f))));
  return f;
}

function candidateRPC(db, d, f, validUntil) {
  const claims = db.json(d.rpc('d1_list_beneficiary_claim_set', 100 + f.n, actor));
  return d.rpc('d1_record_remainder_candidate', f.n, actor,
    `,'AQID','${hash(5000 + f.n)}','3','${validUntil}','${claims.set_hash}'`);
}

function candidate(db, d, f, seconds = 300) {
  const at = d.clock();
  d.discovery(f.n, at, 904, [], actor);
  db.sql(d.rpc('d1_record_transaction_page', 100 + f.n, actor, ',' + lit(d.page(at, 904, f.issued.pagingToken))));
  return db.json(candidateRPC(db, d, f, d.clock() + seconds));
}

function noAge(snapshot) {
  return { ...snapshot, expiresAt: null,
    funding: { ...snapshot.funding, maximumAgeSeconds: null, expiresAt: null } };
}

function canonicalHash(db, snapshot) {
  // Read PostgreSQL's actual JSONB text; hash those UTF-8 bytes independently of the RPC.
  return createHash('sha256').update(db.sql(`select (${lit(snapshot)})::text;`), 'utf8').digest('hex');
}

async function waitPast(db, at) {
  // Wait naturally outside a SQL statement: S5 keeps its independent 8s query timeout.
  const seconds = Number(db.sql(`select greatest(0,${at}-extract(epoch from clock_timestamp()));`, null));
  assert.ok(Number.isFinite(seconds) && seconds >= 0 && seconds <= 45, 'bounded natural component wait');
  if (seconds > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(seconds * 1000) + 30));
  const result = await db.asyncSQL(`set role service_role; select pg_sleep(greatest(0,${at}-extract(epoch from clock_timestamp())+0.02));`);
  assert.deepEqual(result, { status: 0, stdout: 'SET\n\n', stderr: '' });
}

function jsonResult(result, label, before = ['SET'], after = []) {
  assert.equal(result.status, 0, `${label}: ${JSON.stringify(result)}`);
  assert.equal(result.stderr, '', label);
  const lines = result.stdout.split('\n');
  assert.deepEqual(lines.slice(0, before.length), before, label);
  assert.deepEqual(lines.slice(before.length + 1), [...after, ''], label);
  return JSON.parse(lines[before.length]);
}

async function oneWinner(db, tag, flag, field, first, second) {
  const a = `${tag}_winner`, b = `${tag}_contender`;
  const winner = db.asyncSQL(`set application_name='${a}';begin;set role service_role;${first}select pg_sleep(2);commit;`);
  await db.observe(`select exists(select 1 from pg_stat_activity where application_name='${a}' and wait_event='PgSleep');`);
  const contender = db.asyncSQL(`set application_name='${b}';set role service_role;${second}`);
  await db.observe(`select exists(select 1 from pg_stat_activity w join pg_stat_activity h
    on h.pid=any(pg_blocking_pids(w.pid)) where w.application_name='${b}' and h.application_name='${a}');`);
  const [x, y] = await Promise.all([winner, contender]);
  const accepted = jsonResult(x, a, ['SET', 'BEGIN', 'SET'], ['', 'COMMIT']);
  const replay = jsonResult(y, b, ['SET', 'SET']);
  assert.equal(accepted[flag], true);
  assert.equal(replay[flag], false);
  assert.deepEqual(replay[field], accepted[field]);
  return accepted;
}

function includedOutcome(db, d, f, c, signed) {
  const { n } = f, at = d.clock(), ns = 100 + n, pool = key(n);
  const included = d.observation(n, at, 905, c.transaction_hash, pool, '4', 1);
  included.envelopeXdr = included.raw.transaction.envelope_xdr = signed.signed_xdr;
  d.discovery(n, at, 905, [], actor);
  db.sql(d.rpc('d1_record_transaction_page', ns, actor, ',' + lit(d.page(at, 905, f.issued.pagingToken, [included]))));
  db.sql(d.rpc('d1_record_transaction_page', ns, actor, ',' + lit(d.page(at, 905, included.pagingToken))));
  const history = db.json(d.rpc('d1_load_transaction_history_state', ns, actor));
  const originalPayment = { donor: admin, asset: { type: 'native' }, grossAmount: '2.0000000', confirmedAt: iso(f.input.confirmed_at),
    requestId: id(n), operationId: f.input.payment.operation_id, paymentTransactionHash: hash(n),
    issuanceTransactionHash: f.issued.transactionHash, outcomeHash: f.receipt.outcome_hash, claimableBalanceId: f.observed.claimableBalanceId,
    sequence: '3', namespace: id(ns), network: 'TESTNET', pool };
  const observed = { kind: 'd1_remainder_outcome', revision: 2, candidate: c, originalPayment, observation: included,
    transactionHash: c.transaction_hash, envelopeSha256: signed.envelope_sha256, operationIndex: 0, outcome: 'success',
    donorRefundedPrincipalStroops: c.remaining_stroops, feePayer: pool, feeChargedStroops: '100' };
  return { history, observed };
}

module.exports = { open, original, candidateRPC, candidate, noAge, canonicalHash, waitPast, jsonResult, oneWinner, includedOutcome };
