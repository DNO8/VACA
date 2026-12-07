'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { role, scope, canonical: c, select, jsonb } = f;

// Register only the current T24 cases, in this process. This includes the
// approved two-entry fixture, both actual authority waits, and 1000/1001.
// No historical suite, subprocess test runner, or second invocation.
require('./automatic-successor-evidence.test.cjs');

test('070 independent: setup classification, owner preservation and cursor edges',
  async () => f.withDatabase(async db => {
    db.install();
    const s = db.currentScope;
    const p = db.admit(81, 903, s);
    const call = f.load(p.request, s);
    const unavailable = 'automatic_successor_evidence_unavailable';
    const denied = 'unauthorized_issuance_service_scope';
    const payments = [p];
    const state = () => db.state(...payments);
    const same = action => {
      const before = state();
      try { return action(); }
      finally { assert.equal(state(), before, 'public capture, history or sequence owner changed'); }
    };
    const reject = (expression, code, message, prefix = '', tags = '') => same(() => {
      const got = db.command(prefix + f.expectState(expression, code), role);
      assert.deepEqual(got, { status: 1, stdout: 'SET\n' + tags, stderr: `ERROR:  ${message}\n` });
    });
    const perform = expressions => `do $$ begin ${expressions.map(q => `perform ${q};`).join('\n')} end $$;`;
    const stagedReject = expressions =>
      reject(call, '22023', unavailable, 'begin;' + perform(expressions), 'BEGIN\nDO\n');

    // Independent digest: PostgreSQL renders the EXPECTED projection to text;
    // Node hashes those exact bytes, not JS serialization or the RPC response.
    const exactEmpty = (head, cursor, count) => same(() => {
      const h = p.by('load_transaction_history_state');
      assert.equal(h.coverage_complete, true);
      assert.equal(h.record_count, count);
      assert.equal(h.checkpoint.cursor, cursor);
      const value = {
        kind: 'd1_automatic_successor_evidence', revision: 1, network: 'TESTNET',
        actor: s.actor, namespace: s.namespace, pool: s.pool, request_id: p.request,
        anchor: { sequence: head, hash: c.hash(head), closedAt: db.at },
        history: { first_ledger: 900, cursor, page_count: h.page_count, record_count: count },
        entry_count: 0, entries: []
      };
      const bytes = db.sql(select(jsonb(value)));
      const evidence_hash = createHash('sha256').update(bytes, 'utf8').digest('hex');
      const text = db.sql(select(jsonb({ ...value, evidence_hash })));
      assert.ok(Buffer.byteLength(text, 'utf8') <= 1048576);
      assert.deepEqual(db.command(select(call), role), {
        status: 0, stdout: `SET\n${text}\n`, stderr: ''
      });
    });

    reject(f.load(f.id(999), s), '42501', denied);
    reject(f.load(p.request, { ...s, namespace: f.id(999) }), '42501', denied);
    reject(f.load(p.request, { ...s, pool: c.key(82) }), '42501', denied);
    // Being the genuine registered fixture admin is not issuance enrollment.
    reject(f.load(p.request, { ...s, actor: c.admin }), '42501', denied);

    db.advance(900);
    exactEmpty(900, '0', 0);
    reject(call, '22023', unavailable, 'begin isolation level repeatable read;', 'BEGIN\n');

    // Public 019 operation + 024 transaction, not a type-only setup exception.
    function trustline(n, ledger, limit = '1.0000000') {
      const tx = db.tx(n, ledger, 6, scope.pool);
      const id = String(BigInt(tx.pagingToken) + 1n);
      const raw = {
        id, paging_token: id, transaction_hash: tx.transactionHash,
        transaction_successful: true, source_account: scope.pool,
        created_at: tx.raw.transaction.created_at, type_i: 6, type: 'change_trust',
        asset_type: 'credit_alphanum4', asset_code: 'USD', asset_issuer: f.donor,
        trustee: f.donor, trustor: scope.pool, limit
      };
      const op = { operation_id: id, paging_token: id, ledger, transaction_hash: tx.transactionHash,
        operation: { kind: 'quarantined', reason: 'unsupported_operation', sdk_type: 6,
          source: scope.pool, confirmed_at: db.at, memo: { type: 'none', value: null },
          raw: { transaction: tx.raw.transaction, operation: raw } } };
      return { tx, op };
    }
    const setup = trustline(82, 901);
    stagedReject(db.pages(901, [setup.tx])); // No matching discovery operation.
    const zero = trustline(83, 901, '0.0000000');
    stagedReject(db.pages(901, [zero.tx], [zero.op]));
    const malformed = trustline(84, 901);
    malformed.op.operation.raw.operation.asset_type = 'native';
    stagedReject(db.pages(901, [malformed.tx], [malformed.op]));
    db.advance(901, [setup.tx], [setup.op]);
    exactEmpty(901, setup.tx.pagingToken, 1);

    db.advance(903, [p.payment], [p.op]);
    exactEmpty(903, p.payment.pagingToken, 2);
    const late = trustline(85, 904);
    stagedReject(db.pages(904, [late.tx], [late.op])); // Same valid form, after principal.

    // A real manual preparation, reservation and unsigned journal via original
    // admin RPCs. The evidence reader must neither adopt nor release this owner.
    const manual = f.input(86, db.at, { authorized_by: c.admin,
      payment: f.payment(86, { transaction_hash: c.hash(86), pool: scope.pool }) });
    db.json(select(`public.d1_prepare(${jsonb(manual)})`), role);
    payments.push({ proof: manual.payment });
    const args = `${c.text(manual.request_id)},${c.text(c.admin)}`;
    db.json(select(`public.d1_register_issuance_intent(${args})`), role);
    db.json(select(f.reserve(manual.request_id, '10')), role);
    const spend = db.tx(87, 904, 14, scope.pool, '11');
    db.json(select(`public.d1_save_unsigned_transaction(${args},'AAAA',${c.text(spend.transactionHash)})`), role);
    const owner = () => db.json(select(`jsonb_build_array(${f.active(scope)})`), role)[0];
    const held = owner();
    assert.ok(held);
    reject(f.load(manual.request_id, s), '42501', denied);
    exactEmpty(903, p.payment.pagingToken, 2);
    stagedReject(db.pages(904, [spend]));
    assert.deepEqual(owner(), held);

    // Ingestion in the lock holder changes the financial evidence, not the
    // authority. A waiter that kept the old complete snapshot would return [].
    const writes = db.pages(904).slice(0, 1); // Discovery alone advances.
    const race = await db.race(perform(writes), f.expectState(call, '22023'), role, role);
    assert.equal(race.waited, true);
    assert.deepEqual(race.first, { status: 0, stdout: 'SET\nSET\nBEGIN\nDO\n\nCOMMIT\n', stderr: '' });
    assert.deepEqual(race.second, { status: 1, stdout: 'SET\nSET\n', stderr: `ERROR:  ${unavailable}\n` });
    // Only the holder's public discovery write was intended. Observe the
    // committed state and repeat the denial without any concurrent change.
    assert.deepEqual(owner(), held);
    assert.equal(p.by('load_transaction_history_state').coverage_complete, false);
    reject(call, '22023', unavailable);
    db.advance(904);
    exactEmpty(904, p.payment.pagingToken, 2);

    const head = 4294967295;
    const last = db.tx(88, head, 10, f.donor);
    const cursor = ((1n << 64n) - 4096n).toString();
    last.pagingToken = last.raw.transaction.paging_token = cursor;
    db.advance(head, [last]);
    exactEmpty(head, cursor, 3);
    assert.deepEqual(owner(), held);

    // Invalid cursor representations cannot be persisted through public 024.
    // Attribute these errors to ingestion; do not claim corrupt-table coverage.
    for (const invalid of ['0' + cursor, '18446744073709551615', '18446744073709551616']) {
      const page = { revision: 1, from_cursor: cursor, to_cursor: invalid, through_ledger: head,
        ledger_hash: c.hash(head), closed_at: db.at, records: [] };
      reject(db.admin('record_transaction_page', ',' + jsonb(page)), '22023', 'invalid_transaction_page');
    }
  }));
