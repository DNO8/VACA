const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { withDatabase, canonical, actor, donor, core, id, jsonb } = require('../fixtures/automatic-issuance-cores.cjs');

// Independent byte pins: canonical pre-064 prosrc with the documented gate
// substitutions and only its call targets redirected. Include the AS newlines.
const expected = new Map([
  ['d1_register_issuance_intent(uuid,text)', '9b7ff0bb90c2a8bed97bd46f6fb2611462f0ef2d9dd62546737f5908fb002fc4'],
  ['d1_load_unsigned_transaction(uuid,text)', 'c8cba62aacaae1e7c38f8e0674b94b613ab2dbfd601e510b74ab15af8ad37c87'],
  ['d1_save_unsigned_transaction(uuid,text,text,text)', '82526254490a45d706ee7ac6bf94f8ed8f5f5302985e7f30d37dc2be0c8fa2b4'],
  ['d1_load_discovery_checkpoint(uuid,text)', '8988a1dcfd20d128b23dff40cf5b6f135de35ee6a2631946e936ee354ff84c02'],
  ['d1_record_discovery_page(uuid,text,jsonb)', '6842c551e33b838087d15323d7e762fe59fb9a62b2497aa8b8065301f9b941ae'],
  ['d1_load_discovery_state(uuid,text)', 'f94fc50c9556107089e5c4e8ca8c330956485949336fe08b0f9931796ce1b8bd'],
  ['d1_load_operating_credit(uuid,text,text)', 'eadc9eeccafece01b6f0d2eaf32dfd65c968e7be851c78faf31be3ab102a0379'],
  ['d1_record_operating_credit(uuid,text,jsonb)', '3d5b8932a9e905d78d53ae737e780017fc13370eeb68ccd526a172c1022fe08a'],
  ['d1_load_transaction_history_state(uuid,text)', '27cf5d4179653fc0ccfc9606026cf4aa3d51fb4a4f40c1fdf9cd7ee05ebb7efd'],
  ['d1_record_transaction_page(uuid,text,jsonb)', 'bc71806955f46dd0a9e01a0a260665ca34809144247bd1a8ebbf083a64da33d5'],
  ['d1_list_transaction_records(uuid,text,text,integer)', '0303e45b3f4aacafa5522b5eb098e6b306e6ab549938bfe8bbbf8dd866c55fd6'],
  ['d1_load_operating_credit_state(uuid,text)', 'ef9e50b42eb277e3b79e257b12d0a3c14f377fb2e976760f38796ea1809395fa'],
  ['d1_list_operating_credits(uuid,text,text,integer)', 'd07521fe647a2d08c5fc20ab766757a403ab85550f9a6eee893f4b2a52e46ba3'],
  ['d1_load_issuance_fee_commitments(uuid,text)', 'a1ee3968c0c19670adcba2d72e2d0e6038edc2fcdd11592b61ffeadf9b1549bb'],
  ['d1_record_issuance_fee_commitment(uuid,text,text,text)', 'fabb4bfa8ec2a1e16dad51b43b0998e242727c9435ca64f61c72d0f9a6251530'],
  ['d1_load_initial_financial_observation(uuid,text,text)', '4598409849714a6b2f7672859b63d7a2ec7930a3b846b70cd9090643be8b764a'],
  ['d1_record_initial_financial_observation(uuid,text,jsonb)', '77de4cfbfba97f882eef996d1453ae3a537b639858843d14cf7a42102bf0f40a'],
  ['d1_record_fresh_initial_financial_observation(uuid,text,jsonb)', '898eff9b5cd8588848da009918e75a138cdf765796c07f2d7e6e5461449655b8'],
  ['d1_load_signed_transaction(uuid,text)', '610850194e18668e336b20223258657b5b40e6526fd2007cdb83b9f8b68661f0'],
  ['d1_record_signed_transaction(uuid,text,text,text)', 'b7c7432022eda3c43a09a3b162050dc8293af23556a2e7d6ab58a2f942ae8aa2'],
  ['d1_load_submission_attempt(uuid,text)', '941498e4cb4f41020f817e36def23e323a21cbb719dd006986998ab2fa0a1fce'],
  ['d1_claim_submission_attempt(uuid,text,text,uuid)', 'fd8a3dad1a1c59070128e47600ad0f90b4d24f18873e78096eb5850c64f97a89'],
  ['d1_load_issuance_outcome(uuid,text)', 'fa774439e266b8d84b8d0a5ae1a43155c80b4ae4bdd96a52ef91f33346e7519a'],
  ['d1_record_issuance_outcome(uuid,text,jsonb)', '2329003a9f8a6c12da35165b8a01fac777012e0816f1a5eb6259b904b1da9288'],
  ['d1_reserve_issuance_sequence(uuid,text,text)', '5ce359c3a18ff1caf34f5841e4c6ba5ffa8c794703ac89e542c8d5dee5eb61df'],
  ['d1_load_active_issuance_sequence(uuid,text)', '3b33190d692122841ecaa6b26238efb1d492752b97bca8471465e0d96076a546'],
]);
const service = 'service_role';
const call = (name, n, by, tail = '') => `select public.${name}('${id(n)}','${by}'${tail});`;
const owner = (name, n, tail = '') => call(core(name), n, actor, tail);
const signatures = [...expected.keys()];
const targets = signatures.map(sig => sig.replace(/^\w+/, core));
const lookup = (catalog, signature) => catalog.find(p => p.signature.replaceAll(' ', '') === signature);

test('post-063 private issuance graph (S2, S5)', async t => withDatabase(signatures, async db => {
  const { attempt, snapshot, rejected, sql, json, scenario, command } = db;
  const catalog = () => json(`select jsonb_agg(to_jsonb(p) || jsonb_build_object(
      'signature', p.oid::regprocedure::text, 'definition', pg_get_functiondef(p.oid),
      'comment', obj_description(p.oid, 'pg_proc')) order by p.oid)
      from pg_catalog.pg_proc p where pronamespace = 'public'::regnamespace;`);
  const preCatalog = catalog(), preRows = snapshot();
  await t.test('source, signature metadata and ACL drift abort all DDL and leave data intact', () => {
    for (const [drift, tag, message] of [
      [`do $$ begin execute replace(pg_get_functiondef('public.d1_list_operating_credits(uuid,text,text,integer)'::regprocedure),
        E'\nbegin\n', E'\nbegin\n    -- drift\n'); end $$;`, 'DO', 'source'],
      ['alter function public.d1_load_signed_transaction(uuid,text) strict;', 'ALTER FUNCTION', 'source'],
      ['grant execute on function public.release_request_valid_key(text) to authenticated;', 'GRANT', 'source'],
      ['alter default privileges grant execute on functions to fixture_ungranted;', 'ALTER DEFAULT PRIVILEGES', 'acl'],
    ]) {
      assert.deepEqual(attempt(drift), { status: 1, stdout: `BEGIN\n${tag}\nSET\n`, stderr: `ERROR:  unexpected_d1_issuance_core_${message}\n` });
      assert.deepEqual(catalog(), preCatalog);
      assert.equal(snapshot(), preRows);
    }
  });
  await t.test('all cores install without changing any existing function, ACL, OID or rows', () => {
    assert.deepEqual(attempt(), { status: 0, stdout: 'BEGIN\nSET\nDO\nCOMMIT\n', stderr: '' });
    const post = catalog();
    assert.deepEqual(post.slice(0, preCatalog.length), preCatalog);
    assert.deepEqual(post.slice(preCatalog.length).map(p => p.signature.replaceAll(' ', '')).sort(), [...targets].sort());
    assert.equal(snapshot(), preRows);
  });

  await t.test('exact transformed body parity and unchanged non-ACL metadata on every private clone', () => {
    const post = catalog();
    const metadata = ({ oid, proname, signature, prosrc, proacl, definition, comment, ...rest }) => rest;
    for (const [index, canonical] of signatures.entries()) {
      const source = lookup(preCatalog, canonical), clone = lookup(post, targets[index]);
      assert.ok(clone, targets[index]);
      assert.equal(createHash('sha256').update(clone.prosrc).digest('hex'), expected.get(canonical), targets[index]);
      assert.deepEqual(metadata(clone), metadata(source));
      assert.deepEqual(clone.proacl, ['postgres=X/postgres']);
    }
  });
  await t.test('application roles and an ungranted PUBLIC member cannot invoke any core', () => {
    const before = snapshot();
    for (const role of ['anon', 'authenticated', service, 'fixture_ungranted']) {
      for (const target of targets) {
        const [name, args] = target.slice(0, -1).split('(');
        assert.deepEqual(command(`select public.${name}(${args.split(',').map(type => `null::${type}`)});`, role),
          { status: 1, stdout: 'SET\n', stderr: `ERROR:  permission denied for function ${name}\n` });
      }
    }
    assert.equal(snapshot(), before);
  });

  const d = scenario(true);
  let f, attemptReceipt, ownerReceipt;
  await t.test('owner-only graph records the actual non-admin across evidence and issuance journals', () => {
    for (const name of ['admin_wallets', 'd1_refund_service_scopes', 'd1_issuance_service_scopes']) {
      assert.equal(sql(`select count(*) from public.${name} where ${name === 'admin_wallets' ? 'public_key' : 'actor'} = '${actor}';`), '0');
    }
    f = d.seed(41, actor, { rich: true, deferOutcome: true });
    ownerReceipt = json(owner('d1_load_active_issuance_sequence', 141));
    attemptReceipt = json(owner('d1_load_submission_attempt', 41)).attempt;
    assert.equal(ownerReceipt.intent.preparation_input.authorized_by, actor);
    assert.equal(ownerReceipt.transaction_sequence, '3');
    assert.equal(f.credit.authorized_by, actor);
    assert.equal(attemptReceipt.authorized_by, actor);
    assert.equal(json(owner('d1_load_issuance_fee_commitments', 41)).commitment.authorized_by, actor);
    assert.equal(json(owner('d1_load_signed_transaction', 41)).transaction.authorized_by, actor);
    assert.equal(json(owner('d1_load_initial_financial_observation', 41, `,'${attemptReceipt.snapshot_hash}'`)).observation.authorized_by, actor);
    assert.deepEqual(json(owner('d1_list_operating_credits', 141)).receipts, [f.credit]);
    assert.deepEqual(json(owner('d1_load_operating_credit', 141, `,'${f.credit.observation.operationId}'`)).receipt, f.credit);
    assert.equal(json(owner('d1_list_transaction_records', 141)).records.length, 3);
  });
  await t.test('bad IDs, key, XDR, fee, snapshot, page, and outcome leave all receipts and counters unchanged', () => {
    assert.ok(f, 'owner fixture missing');
    for (const [query, message] of [
      [call(core('d1_register_issuance_intent'), 41, 'not-a-valid-key'), 'invalid_issuance_intent'],
      [owner('d1_load_discovery_checkpoint', 999), 'pool_not_activated'],
      [owner('d1_reserve_issuance_sequence', 41, ",'02'"), 'invalid_issuance_sequence'],
      [owner('d1_save_unsigned_transaction', 41, `,'AB==','${canonical.hash(1041)}'`), 'invalid_unsigned_transaction'],
      [owner('d1_record_issuance_fee_commitment', 41, ",'100','301'"), 'issuance_fee_commitment_conflict'],
      [owner('d1_record_initial_financial_observation', 41, ",'{}'"), 'invalid_initial_financial_observation'],
      [owner('d1_record_fresh_initial_financial_observation', 41, ",'{}'"), 'invalid_initial_financial_observation'],
      [owner('d1_record_signed_transaction', 41, `,'${attemptReceipt.snapshot_hash}','AAAA'`), 'signed_transaction_conflict'],
      [owner('d1_record_discovery_page', 141, ",'{}'"), 'invalid_discovery_page'],
      [owner('d1_record_transaction_page', 141, ",'{}'"), 'invalid_transaction_page'],
      [owner('d1_record_operating_credit', 141, `,${jsonb({ ...f.credit.observation, amountStroops: '1' })}`), 'operating_credit_conflict'],
      [owner('d1_record_issuance_outcome', 41, `,${jsonb({ ...f.observed, observation: {} })}`), 'issuance_outcome_conflict'],
    ]) rejected(query, message);
  });
  await t.test('unknown attempt cannot rearm; included result does not release sequence ownership', () => {
    assert.ok(f, 'owner fixture missing');
    assert.equal(json(owner('d1_load_issuance_outcome', 41)).outcome, null);
    d.prepare(42, 41);
    json(owner('d1_register_issuance_intent', 42));
    rejected(owner('d1_reserve_issuance_sequence', 42, ",'3'"), 'issuance_source_busy');
    const before = snapshot();
    assert.deepEqual(json(owner('d1_claim_submission_attempt', 41, `,null,'${id(999)}'`)), {
      kind: 'd1_submission_claim', revision: 1, claimed: false, attempt: attemptReceipt,
    });
    assert.equal(snapshot(), before);
    const record = owner('d1_record_issuance_outcome', 41, `,${jsonb(f.observed)}`);
    const receipt = json(record);
    assert.equal(receipt.authorized_by, actor);
    assert.equal(receipt.attempt_id, attemptReceipt.attempt_id);
    assert.deepEqual(receipt.observed_outcome, f.observed);
    const stored = snapshot();
    assert.deepEqual(json(record), receipt);
    assert.equal(snapshot(), stored);
    rejected(owner('d1_reserve_issuance_sequence', 42, ",'3'"), 'issuance_source_busy');
    assert.deepEqual(json(owner('d1_load_active_issuance_sequence', 141)), ownerReceipt);
  });
  await t.test('manual admin writes and refund-scoped public readers retain separate authority', () => {
    const manual = scenario().seed(43, canonical.admin, { rich: true });
    assert.equal(manual.receipt.authorized_by, canonical.admin);
    const history = call('d1_load_transaction_history_state', 143, donor);
    rejected(history, 'unauthorized_admin_wallet', service);
    sql(`select public.d1_enroll_refund_service_scope('${donor}','${id(143)}','${canonical.key(43)}');`);
    for (const [name, key] of [['d1_load_active_issuance_sequence', 143], ['d1_load_discovery_checkpoint', 143],
      ['d1_load_discovery_state', 143], ['d1_load_transaction_history_state', 143], ['d1_load_operating_credit_state', 143],
      ['d1_list_operating_credits', 143], ['d1_list_transaction_records', 143], ['d1_load_unsigned_transaction', 43],
      ['d1_load_issuance_outcome', 43]]) {
      assert.deepEqual(json(call(name, key, donor), service), json(call(name, key, canonical.admin), service));
    }
    rejected(call('d1_register_issuance_intent', 43, donor), 'unauthorized_admin_wallet', service);
    rejected(call('d1_reserve_issuance_sequence', 43, donor, ",'2'"), 'unauthorized_admin_wallet', service);
    rejected(call('d1_save_unsigned_transaction', 43, donor, `,'AAAA','${canonical.hash(1043)}'`), 'unauthorized_admin_wallet', service);
    rejected(call('d1_record_operating_credit', 143, donor, `,${jsonb(manual.credit.observation)}`), 'unauthorized_admin_wallet', service);
    rejected(call('d1_claim_submission_attempt', 43, donor, `,null,'${id(999)}'`), 'unauthorized_admin_wallet', service);
  });
}));
