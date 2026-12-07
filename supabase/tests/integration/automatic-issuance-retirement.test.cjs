const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/automatic-issuance-retirement.cjs');
const { select, load, retire, reserve, active, names, role, scope, canonical: c, jsonb, id } = f;
const unauthorized = 'unauthorized_issuance_service_scope', invalid = 'invalid_issuance_retirement_observation';
const evidence = 'issuance_retirement_evidence_conflict', stale = 'issuance_retirement_observation_stale';
const successes = (...lines) => ({ status: 0, stdout: lines.join('\n') + '\n', stderr: '' });
const racedError = (result, message, by) => {
  assert.ok(result.waited, 'observed PostgreSQL blocker');
  assert.equal(result.first.status, 0, result.first.stderr);
  assert.equal(result.first.stderr, '');
  assert.deepEqual(result.second, { ...f.denied(message), stdout: by ? 'SET\nSET\n' : 'SET\n' });
};

test('dormant retirement and both reservation fences (S2, S5)', async t => f.withDatabase(async db => {
  const d = db.scenario(), manual = d.prepare(300, 41), independent = d.prepare(301, 46), seed = db.make(41, 'success', 277);
  for (const n of [300, 301]) db.json(d.rpc('d1_register_issuance_intent', n), role);
  const { request, proof, record, reservation } = seed;
  const r = (p = proof) => retire(request, p);
  const outcomeRead = actor => `public.d1_load_issuance_outcome('${request}','${actor}')`;
  const metadata = () => db.sql(`select jsonb_agg(to_jsonb(p) - 'prosrc' order by oid) from pg_proc p where proname in
    ('d1_reserve_issuance_sequence','d1_reserve_issuance_sequence_automatic_core','d1_automatic_issuance');`);
  const differential = () => [outcomeRead(c.admin), outcomeRead(f.donor), reserve(request, '10'),
    reserve(manual.request_id, '11'), reserve(request, '11'), active(scope)].map(call => db.command(select(call), role))
    .concat(db.command(`begin; ${select(reserve(independent.request_id, '0'))} rollback;`, role));
  db.sql(`select public.d1_enroll_refund_service_scope('${f.donor}','${scope.namespace}','${scope.pool}');`);
  const before = differential(), meta = metadata(), existing = db.snapshot();
  for (const i of [0, 1, 2, 5, 6]) assert.equal(before[i].status, 0, before[i].stderr);

  await t.test('metadata/source pins and inherited default privileges fail atomically', () => {
    const manualFn = 'public.d1_reserve_issuance_sequence(uuid,text,text)';
    const autoFn = 'public.d1_reserve_issuance_sequence_automatic_core(uuid,text,text)';
    for (const [injection, message] of [
      [`alter function ${manualFn} cost 101;`, 'unexpected_d1_retirement_reservation_source'],
      [`do $d$ begin execute replace(pg_get_functiondef('${autoFn}'::regprocedure), 'Expired replay is evidence', 'Source drift'); end $d$;`, 'unexpected_d1_retirement_reservation_source'],
      ['create role fixture_inherited; grant fixture_inherited to service_role; alter default privileges grant execute on functions to fixture_inherited;', 'unexpected_d1_retirement_acl'],
      ['create role fixture_inherited; grant fixture_inherited to authenticated; alter default privileges grant select on tables to fixture_inherited;', 'unexpected_d1_retirement_acl'],
    ]) {
      const result = db.install(injection);
      assert.equal(result.status, 1, JSON.stringify(result));
      assert.equal(result.stderr, `ERROR:  ${message}\n`);
      assert.equal(metadata(), meta);
      assert.equal(db.sql(`select to_regclass('public.d1_issuance_retirements') is null and not exists
        (select from pg_roles where rolname='fixture_inherited');`), 't');
    }
  });
  const installed = db.install();
  assert.equal(installed.status, 0, installed.stderr); assert.equal(installed.stderr, '');
  await t.test('preserves byte-identical manual/refund/pending owner outcomes and metadata', () => {
    assert.equal(metadata(), meta);
    assert.deepEqual(differential(), before);
    assert.equal(db.snapshot(), existing);
  });
  await t.test('private functions, row ACLs and no dispatcher arm', () => {
    for (const by of ['anon', 'authenticated', role, 'fixture_ungranted']) {
      for (const [i, call] of [load(request), r()].entries()) db.reject(call, `permission denied for function ${names[i].split('.')[1]}`, '42501', by);
      for (const table of ['d1_issuance_retirements', 'd1_issuance_retirement_floors']) {
        db.reject(`(select count(*) from public.${table})`, `permission denied for table ${table}`, '42501', by);
      }
    }
    db.reject(f.rpc(request, names[1].split('.')[1], { p_observation: proof }), 'invalid_automatic_issuance_operation', '22023', role);
    db.reject(load(manual.request_id), unauthorized, '42501');
    db.reject(load(request, { ...scope, pool: c.key(45) }), unauthorized, '42501');
    assert.equal(db.sql("select count(*) from pg_class where relname in ('d1_issuance_retirements','d1_issuance_retirement_floors') and relrowsecurity;"), '2');
    assert.equal(db.sql(select(load(request))), '');
  });
  await t.test('historical reservation replay never reacquires even with no active pointer', () => {
    for (const automatic of [false, true]) {
      // Pre-066 differential for history in isolation; rolled back even on RED.
      const result = db.command(`begin; delete from public.d1_active_issuance_sequences where request_id='${request}';
        set role service_role; ${select(reserve(request, '10', scope, automatic))} ${select(active(scope))} rollback;`);
      assert.deepEqual(result, successes('BEGIN', 'DELETE 1', 'SET', db.sql(select(active(scope))), '', 'ROLLBACK'));
    }
  });
  await t.test('missing, unknown and failed evidence retain exact owner; tampering cannot retire', () => {
    for (const [i, mode] of ['no-attempt', 'unknown', 'failed'].entries()) {
      const s = db.make(42 + i, mode);
      db.reject(retire(s.request, s.proof, s.s), evidence, '23505');
      assert.deepEqual(db.json(select(active(s.s))), s.reservation);
    }
    const result = db.command(`begin; update public.d1_issuance_outcomes set receipt=jsonb_set(receipt,'{attempt_id}',to_jsonb('${id(999)}'::text))
      where request_id='${request}'; ${f.expectState(r(), '23505')} rollback;`);
    assert.deepEqual(result, { status: 1, stdout: 'BEGIN\nUPDATE 1\n', stderr: `ERROR:  ${evidence}\n` });
    assert.deepEqual(db.json(select(active(scope))), reservation);
  });
  await t.test('requires exact projection, post-inclusion bounds and current complete aligned coverage', () => {
    const p = seed.advance(903, undefined, [], record.pagingToken);
    for (const value of [null, { ...p, observedAt: 1 }, { ...p, expiresAt: 2 }, { ...p, sequence: 11 },
      { ...p, sequence: '011' }, { ...p, sequence: '9223372036854775808' }, { ...p, namespace: id(999) }, { ...p, pool: c.key(45) },
      { ...p, networkPassphrase: 'wrong' }, { ...p, anchor: { ...p.anchor, sequence: 4294967296 } },
      { ...p, anchor: { ...p.anchor, closedAt: -1 } }, { ...p, anchor: { ...p.anchor, hash: 'invalid' } }]) db.reject(r(value), invalid, '22023');
    for (const value of [{ ...p, sequence: '10' }, { ...p, lastModifiedLedger: 900 }, { ...p, lastModifiedLedger: 904 },
      { ...p, anchor: { ...p.anchor, hash: c.hash(999) } }, proof]) db.reject(r(value), evidence, '23505');
    const next = seed.advance(904, db.confirm(0) + 8, [], record.pagingToken, true);
    db.reject(r(next), evidence, '23505');
    seed.advance(904, next.anchor.closedAt, [], record.pagingToken);
    db.reject(r(next), stale, '22023');
  });
  await t.test('checks fresh DB clock and current checkpoint after real lock waits', async () => {
    let p = seed.advance(905, db.confirm(0) + 8, [], record.pagingToken);
    const advance = d.page(p.anchor.closedAt, 906, record.pagingToken), income = { ...advance, from_cursor: '0', to_cursor: '0' };
    const race = await db.race(d.rpc('d1_record_discovery_page', 141, c.admin, ',' + jsonb(income)) +
      d.rpc('d1_record_transaction_page', 141, c.admin, ',' + jsonb(advance)), f.expectState(r(p), '23505'));
    racedError(race, evidence);
    p = { ...p, anchor: { ...p.anchor, sequence: 906, hash: advance.ledger_hash } };
    while (db.confirm(0) - p.anchor.closedAt < 28) db.sql('select pg_sleep(1);');
    const before = db.state();
    assert.ok(db.confirm(0) - p.anchor.closedAt < 30);
    racedError(await db.race(`select 1 from public.d1_pools where namespace='${scope.namespace}' for update;`,
      f.expectState(r(p), '22023')), stale);
    assert.equal(db.state(), before);
  });
  await t.test('atomic retirement, floor-1 rejection after waits, floor acceptance and immutable old replay', async () => {
    for (const automatic of [false, true]) {
      const s = automatic ? db.make(45) : seed;
      if (!automatic) assert.ok(db.confirm(0) >= reservation.intent.preparation_input.confirmed_at + 300);
      const p = s.advance(910, undefined, [], s.record.pagingToken);
      if (automatic) Object.assign(p, { sequence: '11', lastModifiedLedger: p.anchor.sequence });
      const successor = automatic ? db.admit(145, s.s) : manual.request_id;
      if (automatic) db.json(select(f.rpc(successor, 'd1_register_issuance_intent', {}, s.s)), role);
      // Revocation-first holds membership while a retirement checks the same live scope.
      racedError(await db.race(f.changeScope('revoke', s.s), f.expectState(retire(s.request, p, s.s), '42501')), unauthorized);
      db.sql(f.changeScope('enroll', s.s));
      const successorCall = seq => reserve(successor, seq, s.s, automatic);
      const write = retire(s.request, p, s.s);
      const wait = await db.race(select(write), f.expectState(successorCall('10'), '55000'), undefined, role);
      racedError(wait, 'issuance_sequence_below_retirement_floor', role);
      const result = JSON.parse(wait.first.stdout.split('\n')[2]);
      assert.deepEqual(result, { kind: 'd1_automatic_issuance_retirement', revision: 1, request_id: s.request, network: 'TESTNET', namespace: s.s.namespace,
        pool: s.s.pool, attempt_id: s.outcome.attempt_id, transaction_hash: s.outcome.transaction_hash, outcome_hash: s.outcome.outcome_hash,
        reserved_transaction_sequence: '11', inclusion: { sequence: s.record.ledger, hash: s.record.ledgerHash, closedAt: s.record.closedAt }, observation: p });
      assert.equal(db.sql(select(active(s.s))), '');
      db.reject(successorCall('10'), 'issuance_sequence_below_retirement_floor', '55000', role);
      const next = db.json(select(successorCall('11')), role);
      assert.equal(next.transaction_sequence, '12'); // Not derived from the later account sequence.
      s.advance(911, undefined, [], s.record.pagingToken);
      const after = db.state();
      assert.deepEqual(db.json(select(load(s.request, s.s))), result);
      assert.deepEqual(db.json(select(write)), result);
      for (const mode of [false, true]) {
        assert.deepEqual(db.json(select(reserve(s.request, '10', s.s, mode)), role), s.reservation);
        db.reject(reserve(s.request, '11', s.s, mode), 'issuance_sequence_conflict', '23505', role);
      }
      db.reject(retire(s.request, { ...p, sequence: '13' }, s.s), 'issuance_retirement_conflict', '23505');
      assert.deepEqual(db.json(select(active(s.s))), next);
      assert.equal(db.state(), after);
      db.sql(f.changeScope('revoke', s.s));
      db.reject(load(s.request, s.s), unauthorized, '42501'); db.reject(write, unauthorized, '42501');
    }
  });
}));
