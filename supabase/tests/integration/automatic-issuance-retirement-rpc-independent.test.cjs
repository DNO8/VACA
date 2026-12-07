const test = require('node:test'), a = require('node:assert/strict'), {createHash} = require('node:crypto');
const f = require('../fixtures/automatic-issuance-retirement-rpc.cjs');
test('067 retirement bridge against installed 066', async t => f.withDatabase(async (db,install) => {
  const seed = db.make(41), id = seed.request, by = f.role, scope = f.scope;
  const call = q => db.command(f.select(q),by), hash = () => createHash('sha256').update(db.state()).digest('hex');
  const legacy = () => [f.reserve(id,'10'),f.rpc(id,'d1_load_submission_attempt'),f.rpc(id,'d1_load_issuance_outcome'),f.rpc(id,'invalid')].map(call);
  const baseline = legacy(); a.deepEqual(baseline.map(r=>r.status),[0,0,0,1]);
  await t.test('default and inherited execute fail atomically; existing responses unchanged', () => {
    for (const [ddl,tag] of [['alter default privileges in schema public grant execute on functions to fixture_ungranted;','ALTER DEFAULT PRIVILEGES'],['grant service_role to fixture_ungranted;','GRANT ROLE']]) {
      const h=hash(); a.deepEqual(install(ddl),{status:1,stdout:`BEGIN\n${tag}\nSET\n`,stderr:'ERROR:  unexpected_d1_retirement_rpc_acl\n'});
      a.equal(hash(),h); for (const sig of f.signatures) a.equal(db.sql(`select to_regprocedure('${sig}') is null`),'t');
    }
    const r=install(); a.equal(r.status,0,r.stderr); a.equal(r.stderr,''); a.deepEqual(legacy(),baseline);
    for (const sig of f.signatures) {
      for (const role of [by,'anon','authenticated','fixture_ungranted']) a.equal(db.sql(`select has_function_privilege('${role}','${sig}','execute')`),role===by?'t':'f');
      a.equal(db.sql(`select has_function_privilege('service_role','${sig.replace('(','_core(')}','execute')`),'f');
    }
  });
  await t.test('both public operations reject foreign identities without journal effects', () => {
    const foreign={...scope,actor:f.donor}; db.sql(f.changeScope('enroll',foreign));
    for (const [request,binding] of [[f.id(987),scope],[id,{...scope,pool:f.canonical.key(54)}],[id,{...scope,namespace:f.id(451)}],[id,foreign]]) {
      for (const q of [f.loadRpc(request,binding),f.retireRpc(request,seed.proof,binding)]) db.reject(q,'unauthorized_issuance_service_scope','42501',by);
    }
  });
  let proof;
  await t.test('first write fences consumed sequence; replay never replaces successor', () => {
    proof=seed.advance(903,undefined,[],seed.record.pagingToken); const saved=call(f.retireRpc(id,proof)); a.equal(saved.status,0,saved.stderr);
    a.equal(db.sql('select consumed_sequence from public.d1_issuance_retirement_floors'),'11'); const next=db.admit(146);
    a.equal(call(f.rpc(next,'d1_register_issuance_intent')).status,0); db.reject(f.reserve(next,'10',scope,true),'issuance_sequence_below_retirement_floor','55000',by);
    const owner=db.json(f.select(f.reserve(next,'11',scope,true)),by); a.equal(owner.transaction_sequence,'12'); const h=hash();
    a.deepEqual(call(f.loadRpc(id)),saved); a.deepEqual(call(f.retireRpc(id,proof)),saved); a.equal(hash(),h); a.deepEqual(db.json(f.select(f.active(scope))),owner);
  });
  await t.test('binding and revocation are current after a real lock wait', async () => {
    const bind=actor=>`update public.d1_preparations set input=jsonb_set(input,'{authorized_by}',to_jsonb('${actor}'::text)) where request_id='${id}';`;
    for (const kind of ['binding','revocation']) {
      const q=kind==='binding'?f.loadRpc(id):f.retireRpc(id,proof), other=kind==='binding'?bind(f.donor):f.changeScope('revoke');
      const r=await db.race(other,f.expectState(q,'42501'),undefined,by); a.equal(r.first.status,0,r.first.stderr); a.equal(r.waited,true);
      a.deepEqual(r.second,{status:1,stdout:'SET\nSET\n',stderr:'ERROR:  unauthorized_issuance_service_scope\n'});
      if(kind==='binding') db.sql(bind(scope.actor));
    }
    db.reject(f.loadRpc(id),'unauthorized_issuance_service_scope','42501',by);
  });
}));
