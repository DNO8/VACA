const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/automatic-issuance-retirement-rpc.cjs');
const { role, scope, select, loadRpc, retireRpc, canonical: c, names, signatures } = f;
const unauthorized = 'unauthorized_issuance_service_scope';
const success = (...lines) => ({ status: 0, stdout: lines.join('\n') + '\n', stderr: '' });

test('067 exposes only scoped retirement and preserves canonical reservations', async t => f.withDatabase(async (db, install) => {
  const seed = db.make(41), { request } = seed;
  const load = loadRpc(request), write = p => retireRpc(request, p);
  const preserve = () => [f.reserve(request, '10'), f.reserve(request, '10', scope, true),
    `public.d1_load_issuance_outcome('${request}','${c.admin}')`].map(q => db.command(select(q), role));
  const before = preserve();
  for (const response of before) assert.equal(response.status, 0, response.stderr);
  const catalog = () => db.sql(`select jsonb_agg(pg_get_functiondef(oid) || proacl::text order by oid) from pg_proc
    where pronamespace = 'public'::regnamespace and proname in ('d1_automatic_issuance','d1_reserve_issuance_sequence',
    'd1_load_automatic_issuance_retirement_core','d1_retire_automatic_issuance_sequence_core');`);
  const original = catalog();
  await t.test('fails atomically on pin and ACL drift', () => {
    const core = signatures[0].replace('(text', '_core(text');
    const cases = [
      [`alter function ${core} cost 101;`, 'ALTER FUNCTION', 'unexpected_d1_retirement_core_source'],
      [`do $d$ begin execute replace(pg_get_functiondef('${core}'::regprocedure), 'Same live membership', 'Source drift'); end $d$;`, 'DO', 'unexpected_d1_retirement_core_source'],
      [`grant execute on function ${core} to authenticated;`, 'GRANT', 'unexpected_d1_retirement_rpc_acl'],
      ['alter default privileges grant execute on functions to fixture_ungranted;', 'ALTER DEFAULT PRIVILEGES', 'unexpected_d1_retirement_rpc_acl'],
      ['grant service_role to fixture_ungranted;', 'GRANT ROLE', 'unexpected_d1_retirement_rpc_acl'],
      ['grant select on public.d1_issuance_retirement_floors to fixture_ungranted;', 'GRANT', 'unexpected_d1_retirement_rpc_acl'],
    ];
    const state = db.state();
    for (const [injection, tag, message] of cases) {
      assert.deepEqual(install(injection), { status: 1, stdout: `BEGIN\n${tag}\nSET\n`, stderr: `ERROR:  ${message}\n` });
      assert.equal(db.sql(`select ${signatures.map(s => `to_regprocedure('${s}') is null`).join(' and ')};`), 't');
      assert.equal(catalog(), original); assert.equal(db.state(), state);
    }
  });
  await t.test('exposes two service-role-only wrappers behind the live gate', () => {
    const installed = install();
    assert.equal(installed.status, 0, installed.stderr); assert.equal(installed.stderr, '');
    assert.equal(catalog(), original); assert.deepEqual(preserve(), before);
    assert.deepEqual(db.command(select(load), role), success('SET', ''));
    for (const by of ['anon', 'authenticated', 'fixture_ungranted']) {
      for (const [i, call] of [load, write(seed.proof)].entries()) db.reject(call, `permission denied for function ${names[i].split('.')[1]}`, '42501', by);
    }
    for (const [call, name] of [[f.load(request), 'public.d1_load_automatic_issuance_retirement_core'],
      [f.retire(request, seed.proof), 'public.d1_retire_automatic_issuance_sequence_core']]) {
      db.reject(call, `permission denied for function ${name.split('.')[1]}`, '42501', role);
    }
    for (const table of ['d1_issuance_retirements', 'd1_issuance_retirement_floors']) {
      db.reject(`(select count(*) from public.${table})`, `permission denied for table ${table}`, '42501', role);
    }
    const manual = db.scenario().prepare(300, 41);
    const foreign = { ...scope, actor: f.donor };
    db.sql(f.changeScope('enroll', foreign));
    for (const [id, s] of [[manual.request_id, scope], [request, foreign], [request, { ...scope, pool: c.key(47) }]]) {
      db.reject(loadRpc(id, s), unauthorized, '42501', role);
      db.reject(retireRpc(id, seed.proof, s), unauthorized, '42501', role);
    }
    const state = db.state();
    assert.deepEqual(db.command(`begin; delete from public.d1_automatic_preparations where request_id='${request}';
      set role service_role; ${f.expectState(load, '42501')} rollback;`),
      { status: 1, stdout: 'BEGIN\nDELETE 1\nSET\n', stderr: `ERROR:  ${unauthorized}\n` });
    assert.equal(db.state(), state);
  });
  await t.test('first retirement fences the successor and exact replay never changes it', () => {
    const p = seed.advance(903, undefined, [], seed.record.pagingToken);
    db.reject(write({ ...p, sequence: '10' }), 'issuance_retirement_evidence_conflict', '23505', role);
    const result = { kind: 'd1_automatic_issuance_retirement', revision: 1, network: 'TESTNET', namespace: scope.namespace,
      pool: scope.pool, request_id: request, attempt_id: seed.outcome.attempt_id, transaction_hash: seed.outcome.transaction_hash,
      outcome_hash: seed.outcome.outcome_hash, reserved_transaction_sequence: '11', observation: p,
      inclusion: { sequence: seed.record.ledger, hash: seed.record.ledgerHash, closedAt: seed.record.closedAt } };
    const wire = db.sql(select(f.jsonb(result)));
    assert.deepEqual(db.command(select(write(p)), role), success('SET', wire));
    assert.equal(db.sql(select(f.active(scope))), '');
    const successor = db.admit(145);
    db.json(select(f.rpc(successor, 'd1_register_issuance_intent')), role);
    db.reject(f.reserve(successor, '10', scope, true), 'issuance_sequence_below_retirement_floor', '55000', role);
    const next = db.json(select(f.reserve(successor, '11', scope, true)), role);
    assert.equal(next.transaction_sequence, '12');
    const state = db.state();
    for (const call of [load, write(p)]) assert.deepEqual(db.command(select(call), role), success('SET', wire));
    db.reject(write({ ...p, sequence: '13' }), 'issuance_retirement_conflict', '23505', role);
    assert.deepEqual(db.json(select(f.active(scope))), next); assert.equal(db.state(), state);
    db.sql(f.changeScope('revoke'));
    for (const call of [load, write(p)]) db.reject(call, unauthorized, '42501', role);
  });
}));
