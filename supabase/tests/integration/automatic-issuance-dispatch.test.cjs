const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/automatic-issuance-dispatch.cjs');
const { actor, donor, id, jsonb, namespace, pool, scope, rpc, changeScope, role, canonical: c } = f;
const intent = 'd1_register_issuance_intent', active = 'd1_load_active_issuance_sequence';
const history = 'd1_list_transaction_records', credits = 'd1_list_operating_credits';
const unauthorized = 'unauthorized_issuance_service_scope', malformed = 'invalid_automatic_issuance_arguments';
const sequenceArgs = { p_observed_account_sequence: '2' }, digest = c.hash(1041);
const fees = { p_issuance_fee_stroops: '100', p_future_refund_fee_stroops: '300' };
// Independent inventory of original 064 signatures, grouped by bound first argument.
const requestOps = {
  [intent]: {}, d1_reserve_issuance_sequence: sequenceArgs, d1_load_unsigned_transaction: {},
  d1_save_unsigned_transaction: { p_unsigned_xdr: 'AAAA', p_transaction_hash: digest },
  d1_load_issuance_fee_commitments: {}, d1_record_issuance_fee_commitment: fees,
  d1_load_initial_financial_observation: { p_snapshot_hash: digest },
  d1_record_initial_financial_observation: { p_snapshot: null },
  d1_record_fresh_initial_financial_observation: { p_snapshot: [1] },
  d1_load_signed_transaction: {}, d1_record_signed_transaction: { p_snapshot_hash: digest, p_signed_xdr: '' },
  d1_load_submission_attempt: {}, d1_claim_submission_attempt: { p_snapshot_hash: digest, p_attempt_id: id(1) },
  d1_load_issuance_outcome: {}, d1_record_issuance_outcome: { p_observed_outcome: false },
};
const namespaceOps = {
  [active]: {}, d1_load_discovery_checkpoint: {}, d1_record_discovery_page: { p_page: null },
  d1_load_discovery_state: {}, d1_load_operating_credit: { p_operation_id: '1' },
  d1_record_operating_credit: { p_observation: 12 }, d1_load_transaction_history_state: {},
  d1_record_transaction_page: { p_page: 'opaque' }, [history]: {},
  d1_load_operating_credit_state: {}, [credits]: {},
};
const jsonKeys = new Set(['p_snapshot', 'p_observed_outcome', 'p_page', 'p_observation']);
const select = call => `select ${call};`;

test('automatic issuance dispatch (S2, S5)', async t => f.withDatabase(async db => {
  const request = db.admit(101);
  const otherActor = { ...scope, actor: donor };
  const otherScope = { ...scope, namespace: id(142), pool: c.key(42) };
  db.sql(f.activate(otherScope.pool, otherScope.namespace));
  for (const s of [otherActor, otherScope]) db.sql(changeScope('enroll', s));
  const otherRequest = db.admit(102, otherActor);
  const otherNamespaceRequest = db.admit(103, otherScope);
  const d = db.scenario();
  const manual = d.prepare(40, 41);
  const row = d.observation(41, manual.confirmed_at, 900, manual.payment.transaction_hash, c.admin, '1', 1);
  const page = d.page(manual.confirmed_at, 900, '0', [row]);
  d.discovery(41, manual.confirmed_at, 900, []);
  db.json(d.rpc('d1_record_transaction_page', 141, c.admin, ',' + jsonb(page)), role);
  const call = (name, payload, s) => rpc(request, name, payload, s);
  const run = (name, payload) => db.json(select(call(name, payload)), role);
  const rejectScope = query => db.reject(query, unauthorized, '42501');

  await t.test('records the enrolled non-admin, preserves exact intent and deadline, and keeps sequence ownership', () => {
    const registered = run(intent);
    assert.deepEqual(registered.preparation_input, {
      ...f.input(101, registered.preparation_input.confirmed_at), request_id: request, payment: f.payment(101, { pool }),
    });
    assert.equal(db.sql(`select count(*) from public.admin_wallets where public_key='${actor}';`), '0');
    assert.deepEqual(run(intent), registered);
    const reserved = run('d1_reserve_issuance_sequence', sequenceArgs);
    assert.equal(reserved.transaction_sequence, '3');
    assert.deepEqual(reserved.intent, registered);
    run('d1_save_unsigned_transaction', requestOps.d1_save_unsigned_transaction);
    assert.equal(run('d1_record_issuance_fee_commitment', fees).authorized_by, actor);
    assert.deepEqual(db.json(select(rpc(otherRequest, active, {}, otherActor)), role), reserved);
    rejectScope(call('d1_load_issuance_fee_commitments', {}, otherActor));
    db.json(select(rpc(otherRequest, intent, {}, otherActor)), role);
    db.reject(rpc(otherRequest, 'd1_reserve_issuance_sequence', sequenceArgs, otherActor), 'issuance_source_busy', '55000');
    assert.deepEqual(run(active), reserved);
  });
  await t.test('new writes still honor the original canonical deadline', () => {
    // Real 063 admission within the window; only the clock moves before dispatch.
    const nearExpiry = db.admit(104, scope, 296);
    db.sql('select pg_sleep(4);');
    db.reject(rpc(nearExpiry, intent), 'deadline_expired', '22023');
  });
  await t.test('rejects absent provenance and a manual preparation even within the enrolled pool', () => {
    for (const requestId of [id(999), manual.request_id, null]) rejectScope(rpc(requestId, intent));
  });
  await t.test('rejects a different or unenrolled actor even for namespace operations', () => {
    for (const s of [otherActor, { ...scope, actor: f.beneficiary }, { ...scope, actor: c.admin }]) {
      rejectScope(call(history, {}, s));
    }
  });
  await t.test('rejects wrong pool and wrong namespace even when that other exact scope is live', () => {
    rejectScope(call(intent, {}, { ...scope, pool: otherScope.pool }));
    rejectScope(call(intent, {}, otherScope));
    rejectScope(rpc(otherNamespaceRequest, intent));
  });
  await t.test('only service_role can call the dispatcher; no journal core is exposed', () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      db.reject(call(intent), 'permission denied for function d1_automatic_issuance', '42501', by);
    }
    const before = db.digest();
    for (const [name, payload] of Object.entries({ ...requestOps, ...namespaceOps })) {
      const args = ["null::uuid", "null::text", ...Object.keys(payload).map(key =>
        `null::${jsonKeys.has(key) ? 'jsonb' : key === 'p_attempt_id' ? 'uuid' : 'text'}`)];
      const nameCore = f.core(name);
      assert.deepEqual(db.command(select(`public.${nameCore}(${args})`), role), f.denied(`permission denied for function ${nameCore}`));
    }
    assert.equal(db.digest(), before);
  });
  await t.test('rejects operation aliases, null, non-journal functions and even core names', () => {
    for (const op of [null, '', intent.toUpperCase(), f.core(intent), 'd1_prepare_automatic', 'release_request_valid_key']) {
      db.reject(call(op), 'invalid_automatic_issuance_operation', '22023');
    }
  });
  await t.test('rejects malformed argument sets, identity injection and non-string typed arguments', () => {
    for (const payload of [null, [], 1, { p_actor: actor }, { p_authorized_by: actor }, { p_request_id: request },
      { p_namespace: namespace }, { p_pool: pool }, { unknown: true }]) db.reject(call(intent, payload), malformed, '22023');
    for (const payload of [{}, { p_observed_account_sequence: 2 }, { p_observed_account_sequence: null }]) {
      db.reject(call('d1_reserve_issuance_sequence', payload), malformed, '22023');
    }
    db.reject(call('d1_claim_submission_attempt', { p_snapshot_hash: digest, p_attempt_id: 'not-a-uuid' }), malformed, '22023');
  });
  await t.test('namespace pages use canonical receipts and history is shared with the manual request', () => {
    const discovery = d.page(manual.confirmed_at, 901, '0');
    const recorded = run('d1_record_discovery_page', { p_page: discovery });
    assert.deepEqual(recorded, db.json(d.rpc('d1_record_discovery_page', 141, c.admin, ',' + jsonb(discovery)), role));
    const result = run(history);
    assert.deepEqual(result, db.json(d.rpc(history, 141), role));
    assert.deepEqual(result.records, [row]);
    assert.deepEqual(run(history, { p_limit: 1 }), result);
    assert.deepEqual(run(history, { p_after: row.pagingToken }).records, []);
    assert.deepEqual(run(credits), db.json(d.rpc(credits, 141), role));
  });
  await t.test('only absent list options default; integer type validation is separate from canonical range checking', () => {
    for (const op of [history, credits]) {
      for (const payload of [{ p_after: null }, { p_after: 0 }, { p_limit: null }, { p_limit: '1' }, { p_limit: 1.5 }, { p_limit: 2147483648 }]) {
        db.reject(call(op, payload), malformed, '22023');
      }
    }
    db.reject(call(history, { p_limit: 101 }), 'invalid_transaction_query', '22023');
  });
  await t.test('all 26 fixed cases match the canonical core receipt or validation with no payload reshaping', () => {
    for (const [ops, key] of [[requestOps, request], [namespaceOps, namespace]]) {
      for (const [name, payload] of Object.entries(ops)) {
        const tail = Object.entries(payload).map(([k, v]) => ',' + (jsonKeys.has(k) ? jsonb(v) : c.text(v))).join('');
        const before = db.digest();
        const expected = db.command(`begin; select public.${f.core(name)}('${key}','${actor}'${tail}); rollback;`);
        assert.match(expected.stdout, /^BEGIN\n/);
        expected.stdout = expected.stdout.replace(/^BEGIN\n/, 'SET\n').replace(/ROLLBACK\n$/, '');
        const result = db.command(select(call(name, payload)), role);
        assert.equal(db.digest(), before, name);
        assert.deepEqual(result, expected, name);
      }
    }
  });
  await t.test('revoked scope denies even an exact replay', () => {
    const first = db.command(select(call(intent)), role);
    db.sql(changeScope('revoke'));
    try { rejectScope(call(intent)); } finally { db.sql(changeScope('enroll')); }
    assert.equal(first.status, 0);
    assert.deepEqual(db.command(select(call(intent)), role), first);
  });
  await t.test('revocation-first blocks then denies; dispatch-first holds membership until commit', async () => {
    db.sql(changeScope('revoke'));
    const revoked = db.digest();
    db.sql(changeScope('enroll'));
    const first = await db.race(changeScope('revoke'), f.expectState(call(intent), '42501'), undefined, role);
    assert.deepEqual(first.second, { ...f.denied(unauthorized), stdout: 'SET\nSET\n' });
    assert.deepEqual(first.first, { status: 0, stderr: '', stdout: 'SET\nBEGIN\nrevoked\n\nCOMMIT\n' });
    assert.ok(first.waited);
    assert.equal(db.digest(), revoked);
    db.sql(changeScope('enroll'));
    const replay = db.command(select(call(intent)), role);
    assert.equal(replay.status, 0);
    const second = await db.race(select(call(intent)), changeScope('revoke'), role);
    assert.deepEqual(second.first, { ...replay, stdout: replay.stdout.replace(/^SET\n/, 'SET\nSET\nBEGIN\n') + '\nCOMMIT\n' });
    assert.deepEqual(second.second, { status: 0, stderr: '', stdout: 'SET\nrevoked\n' });
    assert.ok(second.waited);
    assert.equal(db.digest(), revoked);
    rejectScope(call(intent));
  });
  await t.test('original manual writer and refund-scoped reader retain separate gates', () => {
    const manualIntent = db.json(d.rpc(intent, 40), role);
    assert.deepEqual(manualIntent.preparation_input, { ...manual, request: { ...manual.request, beneficiary: f.beneficiary } });
    const legacyRead = d.call(history, 141, donor);
    db.reject(legacyRead, 'unauthorized_admin_wallet', '42501');
    db.sql(`select public.d1_enroll_refund_service_scope('${donor}','${namespace}','${pool}');`);
    assert.deepEqual(db.json(select(legacyRead), role), db.json(d.rpc(history, 141), role));
    db.reject(d.call(intent, 40, donor), 'unauthorized_admin_wallet', '42501');
  });
}));
