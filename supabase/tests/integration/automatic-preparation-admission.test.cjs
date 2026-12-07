const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-preparation-cores.cjs');
const migration = name => path.resolve(__dirname, '../../migrations', name);
const incident = f.request(1).incident_id;
const proof = (n, confirmed, patch = {}) => ({ ...f.payment(n), confirmed_at: confirmed,
  ledger: f.activationLedger, memo_hash: f.memo, ...patch });
const rpc = (value, patch = {}) => `select public.d1_prepare_automatic(
  '${patch.actor ?? f.actor}', '${patch.namespace ?? f.namespace}', '${patch.pool ?? f.pool}',
  '${patch.incident ?? incident}', ${f.jsonb(value)});`;
const enroll = () => `select public.d1_enroll_issuance_service_scope('${f.actor}','${f.namespace}','${f.pool}');`;

test('automatic preparation admission: S2/S4/S5', async t => {
  await f.withDatabase(async db => {
    assert.deepEqual(db.attemptMigration(), { status: 0, stdout: '', stderr: '' });
    db.sql(fs.readFileSync(migration('062_d1_issuance_service_scope.sql'), 'utf8'));
    const target = migration('063_d1_automatic_preparation_admission.sql');
    // The RED run reaches the absent public SQL interface, not a file-read error.
    if (fs.existsSync(target)) db.sql(fs.readFileSync(target, 'utf8'));
    db.sql(f.activate());
    db.sql(enroll());
    const snapshot = () => JSON.stringify([db.snapshot(),
      db.sql("select to_regclass('public.d1_automatic_preparations');") ?
        db.sql('select coalesce(jsonb_agg(to_jsonb(t) order by request_id),\'[]\'::jsonb) from public.d1_automatic_preparations t;') : null,
      db.sql('select coalesce(jsonb_agg(to_jsonb(t) order by actor,namespace,pool),\'[]\'::jsonb) from public.d1_issuance_service_scopes t;')]);
    const rejected = (sql, message, role = 'service_role') => {
      const before = snapshot();
      assert.deepEqual(db.command(sql, role), { status: 1, stdout: 'SET\n', stderr: `ERROR:  ${message}\n` });
      assert.equal(snapshot(), before, 'rejection changed financial or authorization state');
    };
    await t.test('full payment uses registered beneficiary, service identity and original deadline', () => {
      const p = proof(101, db.confirm());
      const receipt = db.json(rpc(p), 'service_role');
      assert.equal(receipt.revision, 1);
      assert.equal(receipt.state, 'allocated');
      assert.match(receipt.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const prep = db.json(`select input from public.d1_preparations where request_id='${receipt.request_id}';`);
      assert.equal(prep.authorized_by, f.actor);
      assert.deepEqual(prep.request, f.request(p.confirmed_at));
      assert.deepEqual(prep.payment, f.payment(101));
      assert.equal(db.sql(`select count(*) from public.admin_wallets where public_key='${f.actor}';`), '0');
      assert.deepEqual(db.json(`select receipt from public.d1_preparations where request_id='${receipt.request_id}';`), receipt);
      assert.equal(db.sql(`select count(*) from public.d1_automatic_preparations where request_id='${receipt.request_id}';`), '1');
      assert.equal(db.observe().payments.find(p => p.operation_id === '101').allocated_stroops, 20000000);
    });
    await t.test('economic replay is stable; changed proof or actor cannot take it over', () => {
      const p = proof(102, db.confirm());
      const first = db.command(rpc(p), 'service_role');
      assert.equal(first.status, 0); assert.equal(first.stderr, '');
      const before = snapshot();
      assert.deepEqual(db.command(rpc(p), 'service_role'), first);
      assert.equal(snapshot(), before);
      rejected(rpc({ ...p, amount: '2.0000001' }), 'automatic_payment_conflict');
      rejected(rpc({ ...p, confirmed_at: p.confirmed_at - 1 }), 'automatic_payment_conflict');
      db.sql(`select public.d1_enroll_issuance_service_scope('${f.donor}','${f.namespace}','${f.pool}');`);
      rejected(rpc(p, { actor: f.donor }), 'automatic_payment_conflict');
    });
    await t.test('only enrolled exact service scope and privileged RPC role can admit', () => {
      const p = proof(103, db.confirm());
      for (const role of ['anon', 'authenticated', 'fixture_ungranted']) {
        rejected(rpc(p), 'permission denied for function d1_prepare_automatic', role);
      }
      for (const actor of [f.admin, f.pool, f.beneficiary]) {
        rejected(rpc(p, { actor }), 'unauthorized_issuance_service_scope');
      }
      rejected(rpc(p, { namespace: f.id(901) }), 'unauthorized_issuance_service_scope');
      rejected(rpc(p, { pool: f.historicalPool }), 'unauthorized_issuance_service_scope');
      assert.equal(db.sql(`select has_table_privilege('service_role','public.d1_automatic_preparations','SELECT,INSERT,UPDATE,DELETE');`), 'f');
    });
    await t.test('caller cannot choose UUID, amount allocation, beneficiary, or deadline', () => {
      const p = proof(104, db.confirm());
      for (const patch of [{ request_id: f.id(104) }, { beneficiary: f.donor }, { allocation_amount: '1.0000000' },
        { deadline: f.deadline(p.confirmed_at + 100) }]) {
        rejected(rpc({ ...p, ...patch }), 'invalid_automatic_preparation');
      }
    });
    await t.test('expired or invalid payment binding cannot create preparation', () => {
      rejected(rpc(proof(105, db.confirm(301))), 'deadline_expired');
      rejected(rpc(proof(106, db.confirm(), { pool: f.historicalPool })), 'payment_binding_mismatch');
      rejected(rpc(proof(107, db.confirm(), { memo_hash: 'b'.repeat(64) })), 'payment_binding_mismatch');
      rejected(rpc(proof(108, db.confirm(), { ledger: f.activationLedger - 1 })), 'payment_before_activation');
    });
    await t.test('manual payment is never adopted; automatic full allocation blocks manual double spend', () => {
      const confirmed = db.confirm();
      db.json(f.prepare(f.input(109, confirmed, { authorized_by: f.admin,
        request: f.request(confirmed, { amount: '1.0000000' }) }), 'd1_prepare'), 'service_role');
      rejected(rpc(proof(109, confirmed)), 'automatic_payment_conflict');
      const p = proof(110, confirmed);
      const automatic = db.json(rpc(p), 'service_role');
      rejected(f.prepare(f.input(111, confirmed, { authorized_by: f.admin, payment: f.payment(110) }), 'd1_prepare'), 'donation_capacity_exceeded');
      assert.equal(db.sql(`select count(*) from public.d1_preparations where request_id='${automatic.request_id}';`), '1');
    });
    await t.test('revocation prevents even replay without financial writes', () => {
      const p = proof(112, db.confirm());
      const original = db.command(rpc(p), 'service_role'); assert.equal(original.status, 0);
      db.sql(`select public.d1_revoke_issuance_service_scope('${f.actor}','${f.namespace}','${f.pool}');`);
      rejected(rpc(p), 'unauthorized_issuance_service_scope');
      db.sql(enroll());
      assert.deepEqual(db.command(rpc(p), 'service_role'), original);
    });
    await t.test('concurrent automatic retries create exactly one preparation and allocation', async () => {
      const p = proof(113, db.confirm());
      const results = await Promise.all([db.concurrent(rpc(p), 'service_role'), db.concurrent(rpc(p), 'service_role')]);
      assert.equal(results[0].status, 0); assert.equal(results[0].stderr, '');
      assert.deepEqual(results[1], results[0]);
      assert.equal(db.sql("select count(*) from public.d1_automatic_preparations where operation_id='113';"), '1');
      assert.equal(db.sql("select count(*) from public.donation_allocations where request_id in (select request_id from public.d1_automatic_preparations where operation_id='113');"), '1');
    });
  });
});
