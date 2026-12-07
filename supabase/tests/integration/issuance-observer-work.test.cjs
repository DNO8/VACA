const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../fixtures/issuance-observer-work.cjs');
const { canonical: c, scope, role, pick, report, select, table } = f;
const invalid = 'invalid_issuance_observer_progress', denied = 'unauthorized_issuance_service_scope';
const stale = 'issuance_observer_work_stale', bound = 'issuance_observer_binding_conflict';
const find = (s, n) => ({ ...s, pool: c.key(n), namespace: f.id(100 + n) });

test('T19 bounded scoped observer work', { timeout: 170000 }, async t => f.withDatabase(async db => {
  for (const [sql, tag] of db.present ? [
    ['alter default privileges grant select on tables to fixture_ungranted;', 'ALTER DEFAULT PRIVILEGES'],
    ['alter default privileges grant execute on functions to fixture_ungranted;', 'ALTER DEFAULT PRIVILEGES'],
    ['grant pg_read_all_data to fixture_ungranted;', 'GRANT ROLE'],
    ['grant pg_write_all_data to service_role;', 'GRANT ROLE'],
    ['grant service_role to anon with inherit false, set true;', 'GRANT ROLE'],
  ] : []) {
    const before = db.state(), result = db.install(sql);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, `BEGIN\n${tag}\nSET\nCREATE TABLE\nCREATE INDEX\nCREATE INDEX\nALTER TABLE\nREVOKE\nCREATE FUNCTION\nCREATE FUNCTION\nCREATE FUNCTION\nREVOKE\nGRANT\n`);
    assert.equal(result.stderr, 'ERROR:  unexpected_issuance_observer_work_acl\n');
    assert.equal(db.sql(`select to_regclass('${table}') is null and not exists
      (select from pg_proc where proname in ('d1_select_issuance_observer_work','d1_record_issuance_observer_progress','d1_issuance_observer_work_core'));`), 't');
    assert.equal(db.state(), before);
  }
  const installed = db.install(); assert.equal(installed.status, 0, installed.stderr); assert.equal(installed.stderr, '');
  const empty = status => ({ kind: 'd1_issuance_observer_work', revision: 1, status, work: null });
  const pull = (s = scope) => db.read(pick(s));
  assert.deepEqual(pull(), empty('idle')); // RED exercises the installed <=068 baseline.
  const update = (w, phase, request, s) => {
    const r = db.read(report(w, phase, request, s)); assert.equal(r.status, 'recorded');
    assert.equal(r.work.version, String(BigInt(w.version) + 1n)); return r.work;
  };
  const open = n => { const s = find(scope, n); db.sql(f.activate(s.pool, s.namespace) + f.changeScope('enroll', s)); return s; };
  const immutable = () => JSON.stringify(db.events());
  const ready = (s, e) => { const r = pull(s); assert.equal(r.status, 'selected'); assert.equal(r.work.operation_id, e.operation_id); return r.work; };
  const race = async (first, second, error) => {
    const r = await db.race(first, second, undefined, role);
    assert.equal(r.waited, true); assert.equal(r.first.status, 0, r.first.stderr); assert.equal(r.first.stderr, '');
    assert.deepEqual(r.second, { status: 1, stdout: 'SET\nSET\n', stderr: `ERROR:  ${error}\n` });
  };
  await t.test('ACL, isolation, live scope and pinned pool after real waits', async () => {
    const v = { operation_id: '1', version: '1' };
    for (const user of ['anon', 'authenticated', 'fixture_ungranted', role]) {
      if (user !== role) for (const call of [pick(), report(v, 'retry')]) {
        db.reject(call, `permission denied for function ${call.split('(')[0].split('.')[1]}`, '42501', user);
      }
      db.reject(`(select count(*) from ${table})`, 'permission denied for table d1_issuance_observer_work', '42501', user);
    }
    const s = open(42); pull(s);
    db.sql(`select public.d1_enroll_refund_service_scope('${f.donor}','${s.namespace}','${s.pool}');`);
    db.reject(pick({ ...s, actor: f.donor }), denied, '42501');
    const before = db.snapshot();
    assert.deepEqual(db.command(`begin isolation level repeatable read; ${f.expectState(pick(s), '25000')}`, role),
      { status: 1, stdout: 'SET\nBEGIN\n', stderr: 'ERROR:  issuance_observer_isolation_required\n' });
    await race(`update public.d1_pools set first_ledger=899 where namespace='${s.namespace}';`, f.expectState(pick(s), '23505'), bound);
    db.sql(`update public.d1_pools set first_ledger=900 where namespace='${s.namespace}';`);
    assert.equal(db.snapshot(), before);
  });

  await t.test('fair sparse selection, memo resolution, foreign/manual and expired payments never adopted', () => {
    const time = db.confirm(1), alternative = { ...scope, actor: f.donor };
    db.sql(f.changeScope('enroll', alternative));
    db.sql(`alter table public.incidents drop constraint incidents_pkey;
      insert into public.incidents values ('ambiguous','draft','${f.donor}'),('ambiguous','vaquita','${f.beneficiary}');`);
    const [unknown, ambiguous, manual, foreign, fresh] = [
      db.event(310, time, { memo_hash: f.memo('late-incident') }), db.event(311, time, { memo_hash: f.memo('ambiguous') }),
      ...[312, 313, 314].map(n => db.event(n, time)),
    ];
    const m = db.scenario().prepare(312, 41, time, manual.operation_id);
    db.admit(foreign, 'membership', alternative);
    db.publish([unknown, ambiguous, manual, foreign, fresh]);
    const baseline = db.state(), events = immutable();
    let w = ready(scope, unknown); assert.equal(w.disposition, 'unresolved');
    assert.equal(w.incident_id, null); assert.equal(w.version, '1');
    assert.equal(db.sql(`select count(*) from ${table};`), '1'); assert.equal(db.state(), baseline);
    db.sql(`insert into public.incidents values ('late-incident','vaquita','${f.beneficiary}');`);
    const resolved = db.state();
    w = update(w, 'retry'); assert.equal(w.incident_id, 'late-incident'); assert.equal(w.disposition, 'ready');
    assert.equal(ready(scope, ambiguous).disposition, 'ambiguous');
    for (const event of [manual, foreign]) {
      w = ready(scope, event); assert.equal(w.disposition, 'manual_review'); assert.equal(w.request_id, null);
    }
    w = ready(scope, fresh); assert.equal(w.disposition, 'ready'); assert.deepEqual(pull(), empty('idle'));
    db.reject(report(w, 'pre_admission_expired'), invalid, '22023');
    db.reject(report(w, 'scope_denied'), invalid, '22023');
    assert.equal(immutable(), events); assert.equal(db.state(), resolved);
    db.json(db.scenario().rpc('d1_register_issuance_intent', 312), role);
    db.json(select(f.reserve(m.request_id, '10')), role);
    const held = db.snapshot(); assert.deepEqual(pull(), empty('held')); assert.equal(db.snapshot(), held);
    const expiredScope = open(43), at = db.confirm(301), expired = db.event(315, at);
    const unresolved = db.event(316, at, { memo_hash: f.memo('not-registered') });
    db.publish([expired, unresolved], expiredScope);
    const financial = db.state();
    w = ready(expiredScope, expired); assert.equal(w.disposition, 'expired_unprepared'); assert.equal(w.request_id, null);
    w = ready(expiredScope, unresolved); assert.equal(w.disposition, 'unresolved');
    w = update(w, 'pre_admission_expired', null, expiredScope);
    assert.deepEqual([w.disposition, w.last_phase, w.request_id, w.due_at], ['expired_unprepared', null, null, null]);
    assert.equal(db.state(), financial);
  });

  await t.test('crash recovery returns original request after deadline and incident deletion', async () => {
    const s = open(47), e = db.event(317, db.confirm(285));
    db.publish([e], s); const request = db.admit(e, 'membership', s);
    db.sql("delete from public.incidents where incident_id='membership';");
    await new Promise(resolve => setTimeout(resolve, Math.max(0, (e.confirmed_at + 301 - db.confirm(0)) * 1000)));
    const financial = db.state(), events = immutable(), w = ready(s, e);
    assert.ok(db.confirm(0) >= e.confirmed_at + 300);
    assert.deepEqual([w.disposition, w.request_id, w.incident_id], ['ready', request, 'membership']);
    db.reject(report(w, 'pre_admission_expired', null, s), invalid, '22023');
    assert.equal(db.state(), financial); assert.equal(immutable(), events);
    db.sql(`insert into public.incidents values ('membership','vaquita','${f.beneficiary}');`);
  });

  for (const [n, mode] of [[44, 'positive-first'], [45, 'retirement-first'], [46, 'failed']]) {
    await t.test(`canonical recovery and progress: ${mode}`, async () => {
      const s = open(n), at = db.confirm(1), e = db.event(320 + n, at), other = db.event(330 + n, at);
      db.publish([e, other], s);
      const request = db.admit(e, 'membership', s), journal = db.journal(n, e, request, s);
      journal.reserve();
      db.sql('update public.incidents set stellar_pubkey = ' + c.text(f.donor) + " where incident_id='membership';");
      const financial = db.state(), events = immutable();
      let w = ready(s, e); assert.equal(w.request_id, request); assert.equal(w.incident_id, 'membership');
      assert.deepEqual(pull(s), empty('held'));
      db.reject(report(w, 'pre_admission_expired', null, s), invalid, '22023');
      db.reject(report(w, 'submission_acknowledged', request, s), invalid, '22023');
      db.reject(report(w, 'cb_observed', request, s), invalid, '22023');
      db.reject(report(w, 'submission_unknown', f.id(1), s), invalid, '22023');
      db.reject(report(w, 'retry', null, s, '01'), invalid, '22023');
      if (n === 44) {
        await race(`set local role ${role}; ${select(report(w, 'submission_unknown', request, s))}`,
          f.expectState(report(w, 'submission_unknown', request, s), '40001'), stale);
        db.reject(report(w, 'retry', null, s), stale, '40001');
        w = { ...w, version: String(BigInt(w.version) + 1n) };
        const beforeRevoke = db.snapshot();
        await race(f.changeScope('revoke', s), f.expectState(report(w, 'retry', null, s), '42501'), denied);
        db.sql(f.changeScope('enroll', s));
        assert.equal(db.snapshot(), beforeRevoke);
      }
      w = update(w, 'submission_unknown', request, s);
      assert.deepEqual([w.last_phase, w.attempt_id, w.outcome, w.cb_seen, w.retired], ['submission_unknown', null, null, false, false]);
      assert.equal(db.state(), financial);
      journal.attempt();
      w = update(w, 'submission_acknowledged', request, s);
      assert.equal(w.attempt_id, f.id(n)); assert.equal(w.outcome, null);
      w = update(w, 'discovery_pending', request, s); assert.equal(w.last_phase, 'submission_acknowledged');
      journal.outcome(mode === 'failed');
      const included = db.state();
      if (mode === 'failed') {
        db.reject(report(w, 'cb_observed', request, s), invalid, '22023');
        w = update(w, 'retry', null, s);
        assert.deepEqual([w.disposition, w.last_phase, w.outcome, w.retired, w.cb_seen], ['manual_review', 'issuance_failed', 'failed', false, false]);
        assert.deepEqual(pull(s), empty('held')); assert.equal(db.state(), included);
      } else {
        w = update(w, 'included_unobserved', request, s);
        assert.deepEqual([w.disposition, w.outcome, w.retired, w.cb_seen], ['ready', 'success', false, false]);
        if (mode === 'positive-first') {
          w = update(w, 'cb_observed', request, s); assert.equal(w.disposition, 'ready');
          w = update(w, 'included_unobserved', request, s); assert.equal(w.last_phase, 'cb_observed');
          assert.equal(w.cb_seen, true);
        }
        assert.equal(db.state(), included);
        journal.retire(); const retired = db.state();
        w = update(w, 'retry', null, s); assert.equal(w.retired, true);
        if (mode === 'retirement-first') {
          assert.equal(w.disposition, 'ready'); assert.equal(w.cb_seen, false);
          w = update(w, 'cb_observed', request, s);
        }
        assert.deepEqual([w.disposition, w.cb_seen, w.retired, w.outcome], ['complete', true, true, 'success']);
        assert.equal(db.state(), retired);
      }
      assert.equal(immutable(), events);
      db.sql('update public.incidents set stellar_pubkey = ' + c.text(f.beneficiary) + " where incident_id='membership';");
    });
  }
}));
