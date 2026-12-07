const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/issuance-observer-admission.cjs');
const { scope, role, load, commit, record, page, tables, memo, canonical: c, select, changeScope, expectState } = f;
const invalid = 'invalid_issuance_observer_page', stale = 'issuance_observer_stale';
const unauthorized = 'unauthorized_issuance_service_scope', bound = 'issuance_observer_binding_conflict';
const conflict = 'issuance_observer_event_conflict', at = 1795564200;
const initial = { kind: 'd1_issuance_observer_state', revision: 1, ...scope, first_ledger: 900,
  checkpoint: null, cursor: '0', version: '0', coverage_complete: false };
const next = (p, v) => ({ ...initial, version: String(v), cursor: p.to_cursor, coverage_complete: p.complete,
  checkpoint: { cursor: p.to_cursor, through_ledger: p.through_ledger, ledger_hash: p.ledger_hash, closed_at: p.closed_at } });
const raced = (r, expected) => {
  assert.equal(r.waited, true, 'observed PostgreSQL lock wait'); assert.equal(r.first.status, 0, r.first.stderr);
  assert.equal(r.first.stderr, ''); assert.deepEqual(r.second, expected);
};
const raceError = msg => ({ status: 1, stdout: 'SET\nSET\n', stderr: `ERROR:  ${msg}\n` });

test('separate observer and atomic admission (T17; S2 S4 S5 S7)', { timeout: 170000 }, async t => f.withDatabase(async db => {
  const scenario = db.scenario();
  const manual = scenario.prepare(309, 41);
  db.json(scenario.rpc('d1_register_issuance_intent', 309), role);
  db.json(select(f.reserve(manual.request_id, '10')), role);
  db.sql(`select public.d1_enroll_refund_service_scope('${f.donor}','${scope.namespace}','${scope.pool}');`);
  db.scenario().discovery(41, at, 900, []);
  const baseline = db.state();
  const otherActor = { ...scope, actor: f.donor };
  const p0 = page(900, at);
  for (const inject of [
    'create role observer_leak; alter default privileges grant select on tables to observer_leak;',
    'create role observer_leak; grant observer_leak to authenticated; alter default privileges grant execute on functions to observer_leak;',
    'grant service_role to anon with inherit true;',
    'grant service_role to authenticated with inherit false, set true;',
  ]) {
    if (!db.present) break; // RED reaches the public RPC against the installed pre-068 baseline.
    const r = db.install(inject);
    assert.equal(r.status, 1); assert.equal(r.stderr, 'ERROR:  unexpected_issuance_observer_acl\n');
    assert.equal(db.sql(`select to_regclass('public.${tables[0]}') is null and not exists
      (select from pg_roles where rolname='observer_leak') and to_regprocedure('public.d1_load_issuance_observer(text,uuid,text)') is null;`), 't');
  }
  const installed = db.install();
  assert.equal(installed.status, 0, installed.stderr); assert.equal(installed.stderr, '');
  assert.deepEqual(db.command(select(load()), role), { status: 0, stdout: `SET\n${db.sql(`select '${JSON.stringify(initial)}'::jsonb;`)}\n`, stderr: '' });

  await t.test('only service_role executes, RLS denies all direct app access', async () => {
    for (const by of ['anon', 'authenticated', 'fixture_ungranted', role]) {
      if (by !== role) for (const [call, name] of [[load(), 'load_issuance_observer'], [commit(0, p0), 'commit_issuance_observer_page']]) {
        await db.reject(call, `permission denied for function d1_${name}`, '42501', by);
      }
      for (const table of tables) await db.reject(`(select count(*) from public.${table})`, `permission denied for table ${table}`, '42501', by);
    }
    assert.equal(db.sql(`select count(*) from pg_class where relname in ('${tables.join("','")}') and relrowsecurity;`), '2');
    assert.equal(db.sql(`select count(*) from pg_proc where proname in ('d1_load_issuance_observer','d1_commit_issuance_observer_page')
      and prosecdef and proconfig = array['search_path=""'];`), '2');
    await db.reject(load(otherActor), unauthorized, '42501'); // B enrollment does not authorize issuance.
    await db.reject(load({ ...scope, pool: c.key(45) }), unauthorized, '42501');
    assert.equal(db.state(), baseline);
  });

  const below = record(899, 1, at - 1);
  const good = record(900, 2, at);
  const nonHash = record(900, 3, at, { memo_hash: null });
  const ignored = record(900, 4, at, { type: 'outgoing_payment', memo_hash: null });
  const unknown = record(900, 5, at, { memo_hash: memo('missing') });
  const ambiguous = record(900, 6, at, { memo_hash: memo('ambiguous') });
  const p = page(900, at, '0', [below, good, nonHash, ignored, unknown, ambiguous]);
  await t.test('strict bounded projection and no writes/counters on rejection', async () => {
    const last = p.to_cursor;
    for (const bad of [null, { ...p, beneficiary: f.donor }, { ...p, complete: true },
      { ...p0, complete: false }, { ...p0, to_cursor: last }, { ...p, to_cursor: good.paging_token },
      { ...p, records: Array(51).fill(good) }, { ...p, records: [...p.records].reverse() },
      { ...p, closed_at: '2026-02-30T00:00:00Z' }, { ...p, closed_at: 253402300800 }, { ...p, closed_at: at + 0.5 },
      { ...p, through_ledger: 899 }, { ...p, through_ledger: 4294967296 }, { ...p, ledger_hash: 'xyz' },
      ...[{ request_id: f.id(5) }, { incident_id: 'membership' }, { amount: '2' }, { status: 'issued' },
        { memo_hash: 'D1OPS' }, { confirmed_at: at + 1 }, { confirmed_at: at - 1 }, { confirmed_at: '2026-11-25T00:00:00Z' },
        { paging_token: '18446744073709551616', operation_id: '18446744073709551616' }, { operation_id: '2' },
        { ledger: 899 }, { paging_token: String(900n << 32n), operation_id: String(900n << 32n) }]
        .map(patch => page(900, at, '0', [{ ...good, ...patch }]))]) await db.reject(commit(0, bad), invalid, '22023');
    await db.reject(commit(0, page(900, at, last)), stale, '40001');
    await db.reject(commit(1, p), stale, '40001');
    assert.deepEqual(db.read(load()), initial);
  });

  await t.test('admit only incoming hash memos, hold unresolved rows, preserve beneficiary and journals', async () => {
    db.sql(`alter table public.incidents drop constraint incidents_pkey;
      insert into public.incidents values ('ambiguous','draft','${f.donor}'),('ambiguous','vaquita','${f.beneficiary}');`);
    // Preexisting exact event exercises storage convergence independently of the CAS replay fence.
    db.sql(`insert into public.${tables[1]}(operation_id, namespace, transaction_hash, memo_hash, confirmed_at, incident_id, resolution)
      values ('${good.operation_id}','${scope.namespace}','${good.transaction_hash}','${good.memo_hash}',${at},'membership','resolved');`);
    const before = db.state();
    assert.deepEqual(db.read(commit(0, p)), next(p, 1));
    await db.reject(commit(0, p), stale, '40001');
    const expected = [good, unknown, ambiguous].map((r, i) => ({ operation_id: r.operation_id, namespace: scope.namespace,
      transaction_hash: r.transaction_hash, memo_hash: r.memo_hash, confirmed_at: r.confirmed_at,
      incident_id: i === 0 ? 'membership' : null, resolution: ['resolved', 'unresolved', 'ambiguous'][i] }));
    assert.deepEqual(db.events().map(e => ({ ...e, operation_id: String(e.operation_id) })), expected);
    assert.equal(db.state(), before);
    const end = page(900, at, p.to_cursor);
    for (const bad of [{ ...end, ledger_hash: c.hash(100) }, { ...end, closed_at: at + 1 },
      page(901, at, p.to_cursor), { ...page(901, at + 1, p.to_cursor), ledger_hash: end.ledger_hash }, page(899, at - 1, p.to_cursor)]) {
      await db.reject(commit(1, bad), invalid, '22023');
    }
    assert.deepEqual(db.read(commit(1, end)), next(end, 2));
    await db.reject(commit(2, page(900, at, p.to_cursor, [record(900, 7, at)])), invalid, '22023');
    const alias = record(901, 2, at + 1);
    await db.reject(commit(2, page(901, at + 1, p.to_cursor, [record(901, 1, at + 1), alias])), conflict, '23505');
    assert.equal(db.state(), before);
  });

  await t.test('parallel initialization/CAS, revocation and changed binding after real waits', async () => {
    const secondary = { ...scope, pool: c.key(42), namespace: f.id(142) };
    db.sql(f.activate(secondary.pool, secondary.namespace) + changeScope('enroll', secondary));
    const boot = { ...initial, ...secondary };
    const both = await db.race(`set local role service_role; ${select(load(secondary))}`, select(load(secondary)), undefined, role);
    raced(both, { status: 0, stdout: `SET\nSET\n${db.sql(select(load(secondary)))}\n`, stderr: '' });
    assert.deepEqual(db.read(load(secondary)), boot);
    await db.reject(commit(0, p, secondary), conflict, '23505'); // same operation under a different binding
    assert.deepEqual(db.read(load(secondary)), boot);
    const beforeCas = db.state(), events = db.events();
    raced(await db.race(`set local role service_role; ${select(commit(0, p0, secondary))}`,
      expectState(commit(0, p0, secondary), '40001'), undefined, role), raceError(stale));
    assert.deepEqual(db.read(load(secondary)), { ...next(p0, 1), ...secondary });
    assert.deepEqual(db.events(), events); assert.equal(db.state(), beforeCas);
    const later = page(901, at + 1);
    raced(await db.race(changeScope('revoke', secondary), expectState(commit(1, later, secondary), '42501'), undefined, role), raceError(unauthorized));
    db.sql(changeScope('enroll', secondary));
    assert.deepEqual(db.read(load(secondary)), { ...next(p0, 1), ...secondary });
    raced(await db.race(`update public.d1_pools set first_ledger=899 where namespace='${secondary.namespace}';`,
      expectState(commit(1, later, secondary), '23505'), undefined, role), raceError(bound));
    await db.reject(load(secondary), bound, '23505');
    db.sql(`update public.d1_pools set first_ledger=900 where namespace='${secondary.namespace}';`);
    assert.deepEqual(db.read(load(secondary)), { ...next(p0, 1), ...secondary });
    db.sql(changeScope('enroll', otherActor));
    await db.reject(load(otherActor), bound, '23505');
    await db.reject(commit(2, page(900, at, p.to_cursor), otherActor), bound, '23505');
    assert.deepEqual(db.events(), events);
  });
}));
