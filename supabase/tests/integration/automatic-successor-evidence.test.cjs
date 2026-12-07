const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const { scope, role, select, load, name, anchor, digest, jsonb, canonical: c } = f;
const denied = 'unauthorized_issuance_service_scope', unavailable = 'automatic_successor_evidence_unavailable';
const cb = n => '00000000' + c.hash(n);

test('070 read-only automatic successor evidence', async t => f.withDatabase(async db => {
  db.install();
  const first = db.admit(1, 901), second = db.admit(2, 900, db.currentScope), current = db.admit(3, 902, db.currentScope);
  const call = load(current.request, db.currentScope), query = select(call);
  const stable = () => db.state(first, second, current);
  const reject = (q, code, message, by = role, prefix = '', tags = '', capture = stable) => {
    const before = capture();
    const actual = db.command(prefix + f.expectState(q, code), by);
    assert.equal(capture(), before, 'observed public state changed');
    assert.deepEqual(actual, { status: 1, stdout: 'SET\n' + tags, stderr: `ERROR:  ${message}\n` });
  };
  const bad = (calls = []) => reject(call, '22023', unavailable, role,
    calls.length ? `begin; do $$ begin ${calls.map(q => `perform ${q};`).join('')} end $$;` : '', calls.length ? 'BEGIN\nDO\n' : '');
  const verify = (ledger, entries, capture = stable) => {
    const before = capture();
    const h = current.by('load_transaction_history_state');
    const value = { actor: db.currentScope.actor, namespace: scope.namespace, pool: scope.pool, request_id: current.request,
      kind: 'd1_automatic_successor_evidence', revision: 1, network: 'TESTNET', anchor: anchor(ledger, db.at),
      history: { first_ledger: h.first_ledger, cursor: h.checkpoint.cursor, page_count: h.page_count, record_count: h.record_count },
      entry_count: entries.length, entries };
    const evidence_hash = db.sql(select(digest(jsonb(value))));
    const exact = db.sql(select(jsonb({ ...value, evidence_hash })));
    assert.ok(Buffer.byteLength(exact, 'utf8') <= 1048576);
    const actual = db.command(query, role);
    assert.equal(capture(), before, 'observed public state changed');
    assert.deepEqual(actual, { status: 0, stdout: `SET\n${exact}\n`, stderr: '' });
  };
  await t.test('effective ACL and current authority only; incomplete coverage is not empty', () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) reject(call, '42501', `permission denied for function ${name}`, by);
    reject(load(current.request, { ...db.currentScope, actor: c.key(74) }), '42501', denied);
    reject(load(first.request, db.currentScope), '42501', denied);
    reject(load(current.request, scope), '42501', denied);
    bad();
  });
  db.advance(902, [second.payment, first.payment, current.payment], [second.op, first.op, current.op]);
  await t.test('first issuance: exact digest, empty entries, complete financial history only', () => {
    verify(902, []);
    bad(db.pages(903).slice(0, 1)); // Discovery ahead of the transaction terminal marker.
  });
  const one = db.build(first, 101, 11, 903);
  db.signFirst(one);
  await t.test('unknown, failed and unbound manual-shaped pool spending fail closed', () => {
    const failed = db.tx(551, 903, 14, scope.pool, '11');
    failed.outcome = 'failed'; failed.raw.transaction.successful = false;
    const unknown = db.tx(552, 903, 1, scope.pool, '11'), manual = db.tx(553, 903, 14, scope.pool, '11');
    for (const tx of [failed, unknown, manual]) bad(db.pages(904, [tx]));
  });
  await t.test('retired evidence with conflicting observed and committed fees is unavailable', () => {
    const original = one.record;
    const inconsistent = { ...original, feeBidStroops: '101', raw: { ...original.raw, transaction: { ...original.raw.transaction, max_fee: '101' } } };
    one.record = inconsistent;
    try { bad([...db.pages(904, [inconsistent]), db.outcome(one, cb(101)), db.retire(one, 904)]); }
    finally { one.record = original; }
  });
  db.advance(904, [one.record]);
  const outcome1 = db.json(select(db.outcome(one, cb(101))), role);
  await t.test('positive CB with no retirement stays unavailable', () => bad());
  db.json(select(db.retire(one, 904)), role);
  db.sql(f.changeScope('revoke'));
  const entry1 = db.entry(one, outcome1, 904);
  await t.test('revoked historical actor is provenance, never current authority or owner', () => {
    verify(904, [entry1]);
    reject(load(first.request), '42501', denied);
    current.by('register_issuance_intent');
    reject(f.reserve(current.request, '10', db.currentScope, true), '55000', 'issuance_sequence_below_retirement_floor');
  });
  const two = db.build(second, 102, 12, 905, 'BAUG');
  db.seedSecond(two, one);
  db.advance(906, [two.record]);
  await t.test('two internally bound CBs cannot reuse the same balance identity', () => bad([db.outcome(two, cb(101)), db.retire(two, 906)]));
  const outcome2 = db.json(select(db.outcome(two, cb(102))), role);
  db.json(select(db.retire(two, 906)), role);
  const entries = [db.entry(two, outcome2, 906), entry1]; // Payment order is opposite issuance order.
  await t.test('exact multi-entry ordering by numeric original operation ID', () => verify(906, entries));
  await t.test('authority is rechecked after observed scope and pool lock waits', async () => {
    const before = stable(), s = db.currentScope;
    const raced = async (q, expected) => {
      const result = await db.race(q, f.expectState(call, '42501'), undefined, role);
      assert.ok(result.waited);
      assert.deepEqual(result.first, { status: 0, stdout: `SET\nBEGIN\n${expected}\n\nCOMMIT\n`, stderr: '' });
      assert.deepEqual(result.second, { status: 1, stdout: 'SET\nSET\n', stderr: `ERROR:  ${denied}\n` });
    };
    try { await raced(f.changeScope('revoke', s), 'revoked'); }
    finally { db.sql(f.changeScope('enroll', s)); }
    // Public activation is immutable. Exercise a registry rebind by the owning fixture transaction only.
    try { await raced(`update public.d1_pools set pool='${c.key(74)}' where namespace='${scope.namespace}';`, 'UPDATE 1'); }
    finally { db.sql(`update public.d1_pools set pool='${scope.pool}' where namespace='${scope.namespace}';`); }
    assert.equal(stable(), before);
  });
  await t.test('record bound accepts 1000 and rejects 1001, without pagination or state changes', () => {
    const filler = Array.from({ length: 995 }, (_, i) => {
      const r = db.tx(7000 + i, 907, 10, f.donor);
      r.pagingToken = r.raw.transaction.paging_token = String((907n << 32n) + 4096n * BigInt(i + 1));
      return r;
    });
    db.advance(907, filler);
    assert.equal(current.by('load_transaction_history_state').record_count, 1000);
    const capture = () => db.boundedState([first, second, current], [one, two]);
    verify(907, entries, capture);
    const writes = db.pages(908, [db.tx(8101, 908, 10, f.donor)]).map(q => `perform ${q};`).join('');
    const prefix = `begin; do $$ begin ${writes}
      if (${db.admin('load_transaction_history_state')} ->> 'record_count')::integer <> 1001 then
        raise exception 'fixture_record_count_mismatch';
      end if; end $$;`;
    reject(call, '22023', unavailable, role, prefix, 'BEGIN\nDO\n', capture);
  });
}));
