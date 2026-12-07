const test = require('node:test'), a = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const b = require('../fixtures/automatic-issuance-cores.cjs');
const f = require('../fixtures/automatic-issuance-dispatch.cjs');
const {actor, pool, namespace, scope, role, canonical:c, rpc, id, jsonb} = f;
const migrate=fs.readFileSync(path.resolve(__dirname,'../../migrations/065_d1_automatic_issuance_dispatch.sql'),'utf8');
const intent='d1_register_issuance_intent', history='d1_list_transaction_records', credit='d1_list_operating_credits';
const denied='unauthorized_issuance_service_scope', bad='invalid_automatic_issuance_arguments';
test('T10/S2/S5: immutable baseline receipts and live request binding',async()=>b.withDatabase([],async db=>{
 a.equal(db.attempt().status,0);
 const hash=()=>crypto.createHash('sha256').update(db.snapshot()).digest('hex');
 const absent=()=>a.equal(db.sql("select count(*) from pg_proc where proname='d1_automatic_issuance'"),'0'); absent();
 for(const [setup,undo] of [['grant service_role to authenticated','revoke service_role from authenticated'],['alter default privileges grant execute on functions to fixture_ungranted','alter default privileges revoke execute on functions from fixture_ungranted']]){
  db.sql(setup); const before=hash(),r=db.command(migrate); a.equal(r.status,1);a.equal(r.stderr,'ERROR:  unexpected_d1_automatic_issuance_acl\n');absent();a.equal(hash(),before);db.sql(undo);
 }
 const d=db.scenario(); d.seed(41,c.admin,{deferOutcome:true});
 db.sql(`select public.d1_enroll_refund_service_scope('${f.donor}','${namespace}','${pool}')`);
 const existing=[d.rpc('d1_load_submission_attempt',41),d.rpc('d1_load_active_issuance_sequence',141),d.rpc(history,141,f.donor),d.rpc(intent,41,f.donor)];
 const baseline=existing.map(q=>db.command(q,role));a.deepEqual(baseline.map(r=>r.status),[0,0,0,1]);
 const before=hash();db.sql(migrate);a.equal(hash(),before);a.deepEqual(existing.map(q=>db.command(q,role)),baseline);
 const acl=db.sql(`select string_agg(rolname||':'||has_function_privilege(oid,'public.d1_automatic_issuance(text,uuid,text,uuid,text,jsonb)','execute')::text,',' order by rolname) from pg_roles where rolname in ('anon','authenticated','fixture_ungranted','service_role')`);a.equal(acl,'anon:false,authenticated:false,fixture_ungranted:false,service_role:true');
 db.sql(f.changeScope('enroll')); db.sql(f.changeScope('enroll',{...scope,actor:f.donor}));
 const proof={...f.payment(719,{pool}),confirmed_at:db.confirm(),ledger:900,memo_hash:f.memo};
 const prep=db.json(`select public.d1_prepare_automatic('${actor}','${namespace}','${pool}','${f.request(1).incident_id}',${jsonb(proof)})`,role);
 const rid=prep.request_id, call=(op,p={},s=scope,r=rid)=>rpc(r,op,p,s), run=(op,p)=>db.command(`select ${call(op,p)}`,role);
 const reject=(q,msg=denied,code='42501')=>{const h=hash();a.deepEqual(db.command(f.expectState(q,code),role),f.denied(msg));a.equal(hash(),h)};
 for(const s of [{...scope,actor:f.donor},{...scope,pool:c.key(63)},{...scope,namespace:id(777)}])reject(call(history,{},s));
 reject(call(intent,{},scope,id(41)));reject(call(history,{},scope,id(71)));
 const receipt=run(intent);a.equal(receipt.status,0);a.equal(JSON.parse(receipt.stdout.slice(4)).preparation_input.authorized_by,actor);a.deepEqual(run(intent),receipt);
 a.deepEqual(run('d1_load_active_issuance_sequence'),baseline[1]);reject(call('d1_reserve_issuance_sequence',{p_observed_account_sequence:'2'}),'issuance_source_busy','55000');
 for(const [op,msg] of [[credit,'invalid_operating_credit_query'],[history,'invalid_transaction_query']]){
  const defaultResult=db.command(d.rpc(op,141,c.admin,",'0',100"),role);a.equal(defaultResult.status,0);a.deepEqual(run(op),defaultResult);
  for(const n of [1,100])a.deepEqual(run(op,{p_limit:n}),db.command(d.rpc(op,141,c.admin,`, '0',${n}`),role));
  for(const n of [0,101,-2147483648,2147483647])reject(call(op,{p_limit:n}),msg,'22023');
  for(const p of [{p_limit:-2147483649},{p_limit:0.5},{p_limit:null},{p_after:null},{p_pool:pool},{p_request_id:rid}])reject(call(op,p),bad,'22023');
 }
 reject(call('d1_prepare_automatic'),'invalid_automatic_issuance_operation','22023');
 const wait=async(holder,restore)=>{
  const h=hash();const first=db.concurrent(`set application_name='binding_holder'; begin; ${holder}; select pg_sleep(2); commit`);
  await db.waitForSleep('binding_holder');const second=db.concurrent(`set application_name='binding_waiter'; ${f.expectState(call(intent),'42501')}`,role);
  let blocked=false;const end=Date.now()+1500;do{blocked=db.sql("select exists(select from pg_stat_activity where application_name='binding_waiter' and cardinality(pg_blocking_pids(pid))>0)")==='t'}while(!blocked && Date.now()<end);
  const [x,y]=await Promise.all([first,second]);a.equal(x.status,0);a.ok(blocked);a.deepEqual(y,{...f.denied(denied),stdout:'SET\nSET\n'});db.sql(restore);a.equal(hash(),h);
 };
 for(const [table,column,key,orig] of [['d1_preparations','input','authorized_by',actor],['d1_automatic_preparations','proof','pool',pool]]){
  const patch=v=>`update public.${table} set ${column}=jsonb_set(${column},'{${key}}',to_jsonb('${v}'::text)) where request_id='${rid}'`;await wait(patch(c.key(69)),patch(orig));
 }
 await wait(f.changeScope('revoke'),f.changeScope('enroll'));a.deepEqual(run(intent),receipt);a.deepEqual(existing.map(q=>db.command(q,role)),baseline);
}));
