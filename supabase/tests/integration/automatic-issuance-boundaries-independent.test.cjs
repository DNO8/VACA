const test = require('node:test');
const a = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { withDatabase, actor, donor, canonical, id, jsonb } = require('../fixtures/automatic-issuance-cores.cjs');
// 064 public dispatcher contract: explicit request + namespace inventories, not discovery from pg_proc.
const sig = `register_issuance_intent() reserve_issuance_sequence(text) load_unsigned_transaction() save_unsigned_transaction(text,text) load_issuance_fee_commitments() record_issuance_fee_commitment(text,text) load_initial_financial_observation(text) record_initial_financial_observation(jsonb) record_fresh_initial_financial_observation(jsonb) load_signed_transaction() record_signed_transaction(text,text) load_submission_attempt() claim_submission_attempt(text,uuid) load_issuance_outcome() record_issuance_outcome(jsonb) load_active_issuance_sequence() load_discovery_checkpoint() record_discovery_page(jsonb) load_discovery_state() load_operating_credit(text) record_operating_credit(jsonb) load_operating_credit_state() list_operating_credits(text,integer) load_transaction_history_state() record_transaction_page(jsonb) list_transaction_records(text,integer)`.split(' ').map(s=>'d1_'+s.replace('(',s.endsWith('()')?'(uuid,text':'(uuid,text,'));
const call=(name,n,who,extra='')=>`select public.d1_${name}('${id(n)}','${who}'${extra});`;
test('S2/S5 migration boundaries, row identity after lock wait, and durable actor',()=>withDatabase(sig,async db=>{
 const {sql,json,snapshot,scenario,attempt,rejected,concurrent,waitForSleep}=db;
 const digest=()=>createHash('sha256').update(snapshot()).digest('hex');
 const f=scenario().seed(51,canonical.admin,{deferOutcome:true});
 sql(`select public.d1_enroll_refund_service_scope('${donor}','${id(151)}','${canonical.key(51)}');`);
 const pub=()=>[donor,canonical.admin].map(w=>json(call('load_unsigned_transaction',51,w),'service_role'));
 const denied=()=>rejected(call('record_issuance_fee_commitment',51,donor,",'100','300'"),'unauthorized_admin_wallet','service_role');
 const before=pub(); a.deepEqual(before[0],before[1]); denied();
 const rows=digest();const catalog=()=>sql(`select md5(string_agg(to_jsonb(p)::text,'|' order by oid)) from pg_proc p where pronamespace='public'::regnamespace;`); const pre=catalog();
 for(const [ddl,tags,err] of [
 ["alter function public.d1_load_operating_credit_state(uuid,text) parallel restricted;",'ALTER FUNCTION','source'],
 ["do $$ begin execute replace(pg_get_functiondef('release_request_valid_key(text)'::regprocedure),'AS $function$','AS $function$ /* probe */ ');end $$;",'DO','source'],
 ['grant fixture_ungranted to authenticated; alter default privileges in schema public grant execute on functions to fixture_ungranted;','GRANT ROLE\nALTER DEFAULT PRIVILEGES','acl']]){
 a.deepEqual(attempt(ddl),{status:1,stdout:`BEGIN\n${tags}\nSET\n`,stderr:`ERROR:  unexpected_d1_issuance_core_${err}\n`});a.equal(catalog(),pre);a.equal(digest(),rows);}
 a.deepEqual(attempt(),{status:0,stdout:'BEGIN\nSET\nDO\nCOMMIT\n',stderr:''});a.equal(digest(),rows);a.deepEqual(pub(),before);denied();
 const targets=sig.map(s=>`'public.${s.replace('(','_automatic_core(')}'::regprocedure`).join(',');
 a.equal(sql(`select count(*) from unnest(array[${targets}]) p cross join pg_roles r where r.rolname in ('anon','authenticated','service_role','fixture_ungranted') and has_function_privilege(r.oid,p,'execute');`),'0');
 const d=scenario(true),v=d.seed(52,actor,{deferOutcome:true,rich:true});d.prepare(53,52);
 const own=(name,n=52,tail='')=>call(name+'_automatic_core',n,actor,tail);
 const original=json(own('load_active_issuance_sequence',152));const att=json(own('load_submission_attempt')).attempt;a.equal(att.authorized_by,actor);a.equal(v.credit.authorized_by,actor);
 a.equal(json(own('load_issuance_outcome')).outcome,null);json(own('register_issuance_intent',53));
 const busy=()=>rejected(own('reserve_issuance_sequence',53,",'3'"),'issuance_source_busy');busy();
 const immutable=()=>{const h=digest();a.deepEqual(json(own('claim_submission_attempt',52,`,null,'${id(777)}'`)),{kind:'d1_submission_claim',revision:1,claimed:false,attempt:att});a.equal(digest(),h);};immutable();
 const write=own('record_issuance_outcome',52,','+jsonb(v.observed));a.equal(json(write).authorized_by,actor);immutable();busy();a.deepEqual(json(own('load_active_issuance_sequence',152)),original);
 // A trusted move while the pool is locked must invalidate the discovered binding.
 // The fixture's private graph and original refund-authorized branch must agree.
 for(const [n,ns,other,queries] of [[51,151,152,[call('load_unsigned_transaction',51,donor),call('record_issuance_outcome',51,donor,','+jsonb(f.observed))]],[52,152,151,[own('load_unsigned_transaction'),write]]]){
 for(const query of queries){const h=digest(); const holder=concurrent(`begin;set application_name='binding_move';select 1 from public.d1_pools where namespace='${id(ns)}' for update;select pg_sleep(2);update public.d1_preparations set namespace='${id(other)}' where request_id='${id(n)}';commit;`);
 await waitForSleep('binding_move');const pending=concurrent(`set application_name='binding_reader';${query}`,n===51?'service_role':undefined);
 let blocked=false;for(let i=0;i<8&&!blocked;i++)blocked=sql("select exists(select from pg_stat_activity where application_name='binding_reader' and cardinality(pg_blocking_pids(pid))>0);")==='t';
 const [move,read]=await Promise.all([holder,pending]);a.equal(move.status,0,move.stderr);a.ok(blocked);a.deepEqual(read,{status:1,stdout:n===51?'SET\nSET\n':'SET\n',stderr:'ERROR:  unauthorized_admin_wallet\n'});
 sql(`update public.d1_preparations set namespace='${id(ns)}' where request_id='${id(n)}';`);a.equal(digest(),h);}}
}));
