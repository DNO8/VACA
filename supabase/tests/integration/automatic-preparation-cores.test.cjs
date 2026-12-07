// Isolated SQL contracts; no scope enrollment, issuance, signing or network calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  withDatabase, admin, actor, donor, beneficiary, pool, historicalPool, namespace,
  activationLedger, id, deadline, payment, request, input, reserve, allocate, prepare, activate,
} = require('../fixtures/automatic-preparation-cores.cjs');

const reserveManual = (n, by, value) => reserve(n, by, value, 'reserve_release_request');
const allocateManual = (n, by, value) => allocate(n, by, value, value.pool, 'allocate_donation_to_release_request');
const prepareManual = value => prepare(value, 'd1_prepare');
const service = 'service_role';
const coreNames = ['d1_reserve_release_automatic_core', 'd1_allocate_donation_automatic_core', 'd1_prepare_automatic_core'];
const quotedNames = coreNames.map(name => `'${name}'`).join(',');

test('post-060 private automatic preparation cores', async t => withDatabase(async db => {
  const { sql, json, command, concurrent, waitForSleep, rejected, snapshot, observe, confirm, attemptMigration } = db;
  const confirmed = confirm();
  const functions = `select encode(sha256(convert_to(jsonb_agg(jsonb_build_array(p.oid,
      pg_get_functiondef(p.oid), to_jsonb(p)) order by p.oid)::text, 'UTF8')), 'hex')
      from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname not in (${quotedNames});`;
  const priorFunctions = sql(functions);
  const priorRows = snapshot();
  const coreCount = () => sql(`select count(*) from pg_catalog.pg_proc where pronamespace = 'public'::regnamespace
    and proname in (${quotedNames});`);

  await t.test('source, metadata and ACL drift fail closed before creating any core', () => {
    for (const [drift, label] of [
      [`do $drift$ begin execute replace(pg_get_functiondef('public.reserve_release_request(uuid,text,jsonb)'::regprocedure),
          '    v_content :=', '    /* fixture source drift */ v_content :='); end $drift$;`, 'source'],
      ['alter function public.d1_allocate_donation_private(uuid,text,jsonb,text) strict;', 'metadata'],
      ['grant execute on function public.donation_payment_content(jsonb) to authenticated;', 'source ACL'],
    ]) {
      assert.deepEqual(attemptMigration(drift), {
        status: 1, stdout: '', stderr: 'ERROR:  unexpected_d1_automatic_core_source\n',
      }, label);
      assert.equal(coreCount(), '0');
      assert.equal(sql(functions), priorFunctions);
      assert.equal(snapshot(), priorRows);
    }
  });
  await t.test('unexpected default grants also roll back all private DDL', () => {
    assert.deepEqual(attemptMigration('alter default privileges grant execute on functions to fixture_ungranted;'), {
      status: 1, stdout: '', stderr: 'ERROR:  unexpected_d1_automatic_core_acl\n',
    });
    assert.equal(coreCount(), '0');
    assert.equal(sql(functions), priorFunctions);
    assert.equal(snapshot(), priorRows);
  });
  assert.deepEqual(attemptMigration(), { status: 0, stdout: '', stderr: '' });
  assert.equal(sql(functions), priorFunctions, 'Installation must preserve the original definitions, metadata, ACLs and OIDs');
  assert.equal(snapshot(), priorRows, 'Installation must not create data or admin memberships');

  const legacy = payment(99, { pool: historicalPool });
  json(reserveManual(99, admin, request(confirmed)), service);
  const historical = command(allocateManual(99, admin, legacy), service);
  assert.equal(historical.status, 0);
  assert.equal(historical.stderr, '');
  assert.deepEqual(json(activate(), service), { pool, namespace, first_ledger: activationLedger });

  await t.test('no application role or PUBLIC can execute any core', () => {
    const calls = [reserve(1, actor, request(confirmed)), allocate(1, actor, payment(1)), prepare(input(1, confirmed))];
    for (const role of ['anon', 'authenticated', service, 'fixture_ungranted']) {
      for (const [i, call] of calls.entries()) rejected(call, `permission denied for function ${coreNames[i]}`, role);
    }
    assert.equal(sql(`select count(*) from pg_catalog.pg_proc p, lateral pg_catalog.aclexplode(p.proacl) a
      where p.pronamespace = 'public'::regnamespace and p.proname in (${quotedNames}) and a.grantee = 0;`), '0');
  });

  await t.test('standalone owner calls bind the non-admin actor and preserve immutable request/payment comparisons', () => {
    const canonical = request(confirmed);
    const claim = payment(2);
    const before = observe();
    const reservation = json(reserve(2, actor, canonical));
    assert.deepEqual(reservation, { request_id: id(2), authorized_by: actor, request: canonical,
      state: 'reserved', reserved_at: reservation.reserved_at });
    assert.match(reservation.reserved_at, /\.\d{3}Z$/);
    const persisted = snapshot();
    assert.deepEqual(json(reserve(2, actor, canonical)), reservation);
    assert.equal(snapshot(), persisted);
    rejected(reserve(2, admin, canonical), 'idempotency_conflict');
    rejected(reserve(2, actor, { ...canonical, beneficiary: donor }), 'idempotency_conflict');
    rejected(reserve(3, 'invalid', canonical), 'invalid_release_request');
    rejected(reserve(3, actor, { ...canonical, amount: '02.0000000' }), 'invalid_release_request');
    rejected(reserve(3, actor, { ...canonical, incident_id: 'fixture-unpromoted' }), 'incident_not_promoted');
    rejected(reserve(3, actor, { ...canonical, beneficiary: donor, deadline: deadline(confirmed - 400) }), 'beneficiary_mismatch');
    rejected(reserve(3, actor, { ...canonical, deadline: deadline(confirm(300)) }), 'deadline_expired');
    rejected(allocate(3, actor, { ...claim, operation_id: '02' }), 'invalid_donation_payment');
    rejected(allocate(3, actor, claim, historicalPool), 'donation_pool_mismatch');
    rejected(allocate(3, actor, claim), 'release_request_not_found');
    rejected(allocate(2, admin, claim), 'donation_binding_conflict');
    rejected(allocate(2, actor, { ...claim, donor: admin }), 'donation_request_mismatch');
    const issuedAsset = { type: 'issued', code: 'ABC', issuer: admin };
    rejected(allocate(2, actor, { ...claim, asset: issuedAsset }), 'donation_request_mismatch');
    const first = command(allocate(2, actor, claim));
    assert.equal(first.status, 0);
    assert.equal(first.stderr, '');
    const receipt = JSON.parse(first.stdout);
    assert.deepEqual(receipt, { reservation, payment: claim, allocated_amount: claim.amount,
      state: 'allocated', allocated_at: receipt.allocated_at });
    assert.match(receipt.allocated_at, /\.\d{3}Z$/);
    const after = observe();
    assert.deepEqual(after.payments.find(p => p.operation_id === claim.operation_id), {
      transaction_hash: claim.transaction_hash, operation_id: claim.operation_id, payment: claim,
      donation_stroops: 20000000, allocated_stroops: 20000000,
    });
    assert.equal(after.allocations.find(a => a.request_id === id(2)).authorized_by, actor);
    assert.deepEqual(after.admins, before.admins);
    assert.deepEqual(after.fences, before.fences);
    assert.deepEqual(after.preparations, before.preparations);
    const allocated = snapshot();
    assert.deepEqual(command(allocate(2, actor, claim)), first);
    assert.equal(snapshot(), allocated);
    rejected(allocate(2, actor, { ...claim, amount: '3.0000000' }), 'donation_binding_conflict');
    json(reserve(3, actor, canonical));
    rejected(allocate(3, actor, { ...claim, amount: '3.0000000' }), 'donation_payment_conflict');
    rejected(allocate(3, actor, claim), 'donation_capacity_exceeded');
  });

  await t.test('preparation preserves full receipt, exact expiry and activation/history ordering', () => {
    const value = input(4, confirmed);
    const before = observe();
    const first = command(prepare(value));
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stderr, '');
    const receipt = JSON.parse(first.stdout);
    assert.deepEqual(receipt, { revision: 1, state: 'allocated', request_id: value.request_id,
      allocation: { payment: value.payment, allocated_amount: value.payment.amount, state: 'allocated',
        allocated_at: receipt.allocation.allocated_at, reservation: { authorized_by: actor, request_id: value.request_id,
          request: value.request, state: 'reserved', reserved_at: receipt.allocation.reservation.reserved_at } } });
    const after = observe();
    assert.deepEqual(after.preparations.find(r => r.request_id === id(4)), { request_id: id(4), namespace, input: value, receipt });
    assert.deepEqual(after.payments.find(p => p.operation_id === '4'), { transaction_hash: value.payment.transaction_hash,
      operation_id: '4', payment: value.payment, donation_stroops: 20000000, allocated_stroops: 20000000 });
    assert.equal(after.allocations.find(a => a.request_id === id(4)).authorized_by, actor);
    assert.deepEqual(after.admins, before.admins);
    assert.deepEqual(after.fences, before.fences);
    const allocated = snapshot();
    assert.deepEqual(command(prepare(value)), first);
    assert.equal(snapshot(), allocated);
    rejected(prepare({ ...value, authorized_by: admin }), 'idempotency_conflict');
    rejected(prepare({ ...value, request: { ...value.request, amount: '1.0000000' } }), 'idempotency_conflict');
    rejected(prepare({ ...value, ledger: activationLedger - 1, memo_hash: 'b'.repeat(64) }), 'payment_before_activation');
    rejected(prepare({ ...value, memo_hash: 'b'.repeat(64) }), 'payment_binding_mismatch');
    rejected(prepare({ ...value, request: { ...value.request, deadline: deadline(confirmed + 1) } }), 'payment_binding_mismatch');
    rejected(prepare(input(5, confirm(-60))), 'payment_before_activation');
    rejected(prepare(input(5, confirmed, { payment: payment(5, { pool: historicalPool }) })), 'pool_not_activated');
    rejected(prepare(input(99, confirmed)), 'historical_request');
    rejected(prepare(input(5, confirmed, { payment: value.payment, ledger: activationLedger + 1 })), 'historical_payment');
    rejected(prepare(input(5, confirmed, { payment: payment(2) })), 'historical_payment');
    rejected(prepare(input(5, confirmed, { payment: value.payment })), 'donation_capacity_exceeded');
    rejected(prepare(input(5, confirmed, { request: request(confirmed, { beneficiary: donor }) })), 'beneficiary_mismatch');
    rejected(prepare(input(5, confirm(300))), 'deadline_expired');
    assert.equal(json(prepare(input(5, confirmed))).state, 'allocated', 'same UUID is usable after each rejection');
  });

  await t.test('concurrent preparation consumes capacity once and exact replays do not increment it', async () => {
    const a = input(6, confirmed);
    const b = input(7, confirmed, { payment: a.payment });
    const before = observe();
    const raced = await Promise.all([a, b].map(value => concurrent(prepare(value))));
    assert.deepEqual(raced.map(result => result.status).sort(), [0, 1], JSON.stringify(raced));
    assert.deepEqual(raced.find(result => result.status === 1), {
      status: 1, stdout: '', stderr: 'ERROR:  donation_capacity_exceeded\n',
    });
    const winner = raced.findIndex(result => result.status === 0);
    assert.equal(raced[winner].stderr, '');
    const receipt = JSON.parse(raced[winner].stdout);
    assert.equal(receipt.request_id, [a, b][winner].request_id);
    const after = observe();
    for (const table of ['reservations', 'allocations', 'preparations']) {
      assert.deepEqual(after[table].filter(row => row.request_id !== receipt.request_id), before[table]);
      assert.equal(after[table].filter(row => row.request_id === receipt.request_id).length, 1);
    }
    assert.deepEqual(after.payments.filter(row => row.operation_id !== a.payment.operation_id), before.payments);
    assert.equal(after.payments.find(row => row.operation_id === a.payment.operation_id).allocated_stroops, 20000000);
    for (const key of ['pools', 'fences', 'admins']) assert.deepEqual(after[key], before[key]);
    const stored = snapshot();
    assert.deepEqual(await Promise.all([1, 2].map(() => concurrent(prepare([a, b][winner])))), [raced[winner], raced[winner]]);
    assert.equal(snapshot(), stored);
  });

  await t.test('pool-row waiting never extends confirmed_at + 300; expired replay remains evidence', async () => {
    const cutoff = confirm(295);
    const replay = input(8, cutoff);
    const saved = command(prepare(replay));
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stderr, '');
    const blocker = concurrent(`begin; set local application_name = 'fixture_core_pool_blocker';
      select namespace from public.d1_pools where namespace = '${namespace}' for update;
      select pg_catalog.pg_sleep(6); commit;`);
    await waitForSleep('fixture_core_pool_blocker');
    assert.equal(sql(`select clock_timestamp() < '${deadline(cutoff)}'::timestamptz;`), 't');
    rejected(prepare(input(9, cutoff)), 'deadline_expired');
    assert.deepEqual(await blocker, { status: 0, stdout: `BEGIN\nSET\n${namespace}\n\nCOMMIT\n`, stderr: '' });
    const stored = snapshot();
    assert.deepEqual(command(prepare(replay)), saved);
    assert.equal(snapshot(), stored);
    rejected(prepare({ ...replay, authorized_by: admin }), 'idempotency_conflict');
  });

  await t.test('registered-beneficiary validation waits for an incident write', async () => {
    sql(`insert into public.incidents values ('fixture-changing', 'community','${beneficiary}');`);
    const blocker = concurrent(`begin; set local application_name = 'fixture_core_incident_blocker';
      update public.incidents set stellar_pubkey = '${donor}' where incident_id = 'fixture-changing';
      select pg_catalog.pg_sleep(2); commit;`);
    await waitForSleep('fixture_core_incident_blocker');
    rejected(reserve(10, actor, request(confirmed, { incident_id: 'fixture-changing' })), 'beneficiary_mismatch');
    assert.deepEqual(await blocker, { status: 0, stdout: 'BEGIN\nSET\nUPDATE 1\n\nCOMMIT\n', stderr: '' });
    assert.equal(json(reserve(10, actor, request(confirmed, { incident_id: 'fixture-changing', beneficiary: donor }))).authorized_by, actor);
  });

  await t.test('manual admin gates, authorized manual preparation and 023 legacy fences are unchanged', () => {
    const value = input(20, confirmed, { authorized_by: admin });
    rejected(reserveManual(20, actor, value.request), 'unauthorized_admin_wallet', service);
    rejected(prepareManual({ ...value, authorized_by: actor }), 'unauthorized_admin_wallet', service);
    const manual = json(prepareManual(value), service);
    assert.equal(manual.allocation.reservation.authorized_by, admin);
    assert.equal(manual.allocation.allocated_amount, '2.0000000');
    assert.deepEqual(json(prepareManual(value), service), manual);
    assert.deepEqual(json(allocateManual(20, admin, value.payment), service), manual.allocation);
    json(reserveManual(21, admin, value.request), service);
    rejected(allocateManual(21, actor, payment(21)), 'unauthorized_admin_wallet', service);
    rejected(allocateManual(21, admin, payment(21)), 'd1_legacy_allocation_forbidden', service);
    json(reserve(22, actor, value.request));
    rejected(allocate(22, actor, payment(22), pool, 'd1_allocate_donation_private'), 'unauthorized_admin_wallet');
    rejected(activate(historicalPool, id(901)), 'historical_pool', service);
    assert.deepEqual(command(allocateManual(99, admin, legacy), service), historical);
    for (const role of ['anon', 'authenticated']) {
      rejected(prepareManual(value), 'permission denied for function d1_prepare', role);
    }
    assert.deepEqual(observe().admins, [{ public_key: admin }]);
  });
}));
