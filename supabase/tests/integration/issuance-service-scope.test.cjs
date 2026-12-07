'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isolated, quote } = require('../fixtures/issuance-service-scope.cjs');

// Synthetic StrKeys: version byte, repeated public bytes, CRC16-XModem; no signing material.
function key(n) {
  const bytes = [48, ...Array(32).fill(n)];
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 32768) ? 4129 : 0)) & 65535;
  }
  bytes.push(crc & 255, crc >> 8);
  const bits = bytes.map(byte => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g).map(bits => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(bits, 2)]).join('');
}
const [admin, pool, pool2, actor, refundActor, spare, donor, beneficiary] = Array.from({ length: 8 }, (_, i) => key(i + 1));
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ns, ns2, absent] = [id(101), id(102), id(103)];
const registry = 'd1_issuance_service_scopes';
const invalid = 'invalid_issuance_service_scope', denied = 'unauthorized_issuance_service_scope';
const fn = name => `d1_${name}_issuance_service_scope`;
const call = (name, a = actor, n = ns, p = pool) => `select public.${fn(name)}(${[a, n, p].map(quote).join(',')});`;
const admit = (...args) => call('require', ...args);
const service = q => `set role service_role; ${q}`;
const json = x => `${quote(JSON.stringify(x))}::jsonb`;
const receipt = (stdout, status = 0, stderr = '') => ({ status, stdout, stderr });
const concurrent = (stdout, status = 0, stderr = '') => ({ ...receipt(stdout, status, stderr), signal: null });

test('062 dedicated issuance scope on the retained manual/refund schema', { timeout: 160000 }, async t => {
  const db = await isolated(t);
  const incident = 'fixture-issuance-scope';
  db.sql(`insert into public.admin_wallets values ('${admin}');
    insert into public.incidents values ('${incident}','vaquita','${beneficiary}');
    ${service(`select public.d1_activate_pool('${ns}','${pool}',900);
      select public.d1_activate_pool('${ns2}','${pool2}',901);`)}`);
  assert.equal(db.sql(`select public.d1_enroll_refund_service_scope('${refundActor}','${ns}','${pool}');`), 'enrolled\n');
  const confirmed = Math.floor(Date.now() / 1000) - 2;
  const preparation = {
    request_id: id(1), authorized_by: admin, confirmed_at: confirmed, ledger: 900,
    memo_hash: createHash('sha256').update(`vaca.d1.donation.v1\n${incident}`).digest('hex'),
    payment: { transaction_hash: 'a'.repeat(64), operation_id: '123', donor, pool, amount: '2.0000000', asset: { type: 'native' } },
    request: { version: 1, incident_id: incident, donor, beneficiary, amount: '1.0000000', asset: { type: 'native' },
      deadline: new Date((confirmed + 300) * 1000).toISOString().replace('.000Z', 'Z') },
  };
  const prepare = (who = admin) => `select public.d1_prepare(${json({ ...preparation, authorized_by: who })});`;
  const intent = `select public.d1_register_issuance_intent('${id(1)}','${admin}');`;
  const sequence = `select public.d1_reserve_issuance_sequence('${id(1)}','${admin}','1');`;
  const manual = [prepare(), intent, sequence].map(q => db.sql(service(q)));
  assert.equal(JSON.parse(manual[0].split('\n')[1]).state, 'allocated');
  assert.equal(JSON.parse(manual[2].split('\n')[1]).transaction_sequence, '2');
  const beforeFunctions = db.definitions(), beforeTables = db.tables();
  const baseline = db.snapshot(beforeTables);
  db.sql(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
  db.applyScope();
  const tables = db.tables();
  const scopes = () => db.snapshot([registry]);
  const empty = '[[]]\n';
  const unchanged = () => assert.equal(db.snapshot(beforeTables), baseline);
  const reject = (query, message, code = '42501', role) => {
    const before = db.snapshot(tables);
    for (const [verbosity, error] of [['terse', message], ['sqlstate', code]]) {
      const result = db.raw(role ? `set role ${role}; ${query}` : query, verbosity);
      assert.deepEqual(result, receipt(role ? 'SET\n' : '', 1, `ERROR:  ${error}\n`));
      assert.equal(db.snapshot(tables), before);
    }
  };

  await t.test('migration is inert and exact enroll/revoke is idempotent without crossing scopes', () => {
    assert.equal(scopes(), empty);
    assert.equal(db.sql(call('enroll')), 'enrolled\n');
    const first = scopes();
    assert.deepEqual(JSON.parse(first), [[{ actor, namespace: ns, pool }]]);
    assert.equal(db.sql(call('enroll')), 'enrolled\n');
    assert.equal(scopes(), first);
    assert.equal(db.sql(admit()), '\n');
    reject(admit(actor, ns2, pool2), denied);
    reject(admit(spare), denied);
    assert.equal(db.sql(call('enroll', actor, ns2, pool2)), 'enrolled\n');
    assert.equal(db.sql(call('revoke', actor, ns, pool2)), 'revoked\n');
    assert.equal(db.sql(admit()), '\n');
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    reject(admit(), denied);
    assert.equal(db.sql(admit(actor, ns2, pool2)), '\n');
    assert.equal(db.sql(call('revoke', actor, ns2, pool2)), 'revoked\n');
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('operator-only invoker functions, application ACL denial, and private gate', () => {
    const signatures = ['enroll', 'revoke', 'require'];
    for (const role of ['outsider', 'anon', 'authenticated', 'service_role']) {
      for (const name of signatures) reject(call(name), `permission denied for function ${fn(name)}`, '42501', role);
      reject(`select * from public.${registry};`, `permission denied for table ${registry}`, '42501', role);
      assert.equal(db.sql(`select not exists (select from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) as p
        where has_table_privilege('${role}','public.${registry}',p));`), 't\n');
    }
    assert.equal(db.sql(`select relrowsecurity and not exists(select from aclexplode(relacl) where grantee=0)
      from pg_class where oid='public.${registry}'::regclass;`), 't\n');
    for (const name of signatures) {
      assert.equal(db.sql(`select prosecdef = ${name === 'require'} and proconfig=array['search_path=""']
        and not exists(select from aclexplode(proacl) where grantee=0) from pg_proc
        where oid='public.${fn(name)}(text,uuid,text)'::regprocedure;`), 't\n');
    }
    unchanged();
  });

  await t.test('malformed slots and incorrect/missing pool bindings reject without data or counter changes', () => {
    const invalidChecksum = actor.slice(0, -1) + (actor.endsWith('A') ? 'B' : 'A');
    for (const values of [[null, ns, pool], ['*', ns, pool], [invalidChecksum, ns, pool], [actor, null, pool],
      [actor, ns, null], [actor, ns, pool.toLowerCase()]]) {
      for (const name of ['enroll', 'revoke']) reject(call(name, ...values), invalid, '22023');
      reject(admit(...values), denied);
    }
    for (const values of [[actor, absent, pool], [actor, ns, pool2], [actor, ns2, pool]]) {
      reject(call('enroll', ...values), invalid, '22023');
      reject(admit(...values), denied);
    }
    assert.equal(db.sql(call('revoke', actor, absent, pool)), 'revoked\n');
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('pool, admin and refund membership do not confer issuance; current identity is rechecked', () => {
    for (const who of [pool, pool2, admin, refundActor]) reject(admit(who), denied);
    for (const who of [pool, pool2, admin]) reject(call('enroll', who), invalid, '22023');
    assert.equal(db.sql(call('enroll')), 'enrolled\n');
    db.sql(`update public.d1_pools set pool='${actor}' where namespace='${ns2}';`);
    reject(admit(), denied);
    db.sql(`update public.d1_pools set pool='${pool2}' where namespace='${ns2}';`);
    db.sql(`insert into public.admin_wallets values ('${actor}');`);
    reject(admit(), denied);
    reject(call('enroll'), invalid, '22023');
    assert.equal(db.sql(call('revoke')), 'revoked\n'); // Also allowed after actor becomes admin.
    db.sql(`delete from public.admin_wallets where public_key='${actor}';`);
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('manual replay, admin gate and existing refund scope retain their definitions, ACLs and behavior', () => {
    const afterFunctions = db.definitions();
    for (const [name, definition] of Object.entries(beforeFunctions)) assert.deepEqual(afterFunctions[name], definition, name);
    assert.deepEqual([prepare(), intent, sequence].map(q => db.sql(service(q))), manual);
    assert.equal(db.sql(`select public.d1_assert_refund_service_scope_private('${refundActor}','${ns}','${pool}');`), '\n');
    assert.equal(db.sql(call('enroll')), 'enrolled\n');
    reject(prepare(actor), 'unauthorized_admin_wallet', '42501', 'service_role');
    reject(`select public.d1_assert_refund_service_scope_private('${actor}','${ns}','${pool}');`, 'unauthorized_admin_wallet');
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('held admission blocks revoke; same-tuple re-enroll queues behind it', async () => {
    assert.equal(db.sql(call('enroll')), 'enrolled\n');
    const admitted = db.session('admitted', `begin; ${admit()} ${db.hold('admitted')} commit;`);
    await db.sleeping('admitted');
    const revoker = db.session('revoker', call('revoke'));
    await db.blocked('revoker', 'admitted');
    const enroller = db.session('enroller', call('enroll'));
    await db.blocked('enroller', 'revoker');
    assert.equal(db.sql(`select wait_event from pg_stat_activity where application_name='enroller';`), 'advisory\n');
    db.release('admitted');
    assert.deepEqual(await admitted, concurrent('SET\nBEGIN\n\n\nCOMMIT\n'));
    assert.deepEqual(await revoker, concurrent('SET\nrevoked\n'));
    assert.deepEqual(await enroller, concurrent('SET\nenrolled\n'));
    assert.equal(db.sql(admit()), '\n');
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    reject(admit(), denied);
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('absent tuple is serialized without taking the pool lock', async () => {
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    const first = db.session('absent_revoke', `begin; ${call('revoke')} ${db.hold('absent_revoke')} commit;`);
    await db.sleeping('absent_revoke');
    const same = db.session('absent_enroll', call('enroll'));
    await db.blocked('absent_enroll', 'absent_revoke');
    assert.equal(db.sql(call('enroll', spare)), 'enrolled\n');
    db.release('absent_revoke');
    assert.deepEqual(await first, concurrent('SET\nBEGIN\nrevoked\n\nCOMMIT\n'));
    assert.deepEqual(await same, concurrent('SET\nenrolled\n'));
    assert.equal(db.sql(call('revoke')), 'revoked\n');
    assert.equal(db.sql(admit(spare)), '\n');
    assert.equal(db.sql(call('revoke', spare)), 'revoked\n');
    assert.equal(scopes(), empty);
    unchanged();
  });

  await t.test('gate and enrollment recheck a waiting pool rebind; stale exact row remains revocable', async () => {
    assert.equal(db.sql(call('enroll', actor, ns2, pool2)), 'enrolled\n');
    const enrolled = scopes();
    const rebinding = db.session('rebinding', `begin; update public.d1_pools set pool='${spare}' where namespace='${ns2}';
      ${db.hold('rebinding')} commit;`);
    await db.sleeping('rebinding');
    const admitting = db.session('waiting_gate', admit(actor, ns2, pool2));
    await db.blocked('waiting_gate', 'rebinding');
    const enrolling = db.session('waiting_enroll', call('enroll', donor, ns2, pool2));
    // The pool row's first waiter can own the tuple lock while waiting on the updater.
    await db.blocked('waiting_enroll', 'waiting_gate', 'rebinding');
    db.release('rebinding');
    assert.deepEqual(await rebinding, concurrent('SET\nBEGIN\nUPDATE 1\n\nCOMMIT\n'));
    assert.deepEqual(await admitting, concurrent('SET\n', 1, `ERROR:  ${denied}\n`));
    assert.deepEqual(await enrolling, concurrent('SET\n', 1, `ERROR:  ${invalid}\n`));
    assert.equal(scopes(), enrolled);
    reject(call('enroll', actor, ns2, pool2), invalid, '22023');
    reject(admit(actor, ns2, spare), denied);
    assert.equal(db.sql(call('revoke', actor, ns2, pool2)), 'revoked\n');
    assert.equal(db.sql(call('revoke', actor, ns2, pool2)), 'revoked\n');
    assert.equal(scopes(), empty);
    db.sql(`update public.d1_pools set pool='${pool2}' where namespace='${ns2}';`);
    unchanged();
  });
});
