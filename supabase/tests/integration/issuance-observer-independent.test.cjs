const {test}=require('node:test'), A=require('node:assert/strict'), hash=x=>require('node:crypto').createHash('sha256').update(x).digest('hex');
const f=require('../fixtures/issuance-observer-admission.cjs'), {tables,record,page,commit,load,role,scope,canonical:c}=f;
test('independent T17 public admission S2/S4/S5/S7',{timeout:170000},async t=>f.withDatabase(async db=>{
 const T=1795564200, p=page(900,T), baseline=db.state();
 A.equal(db.sql(`select to_regclass('public.${tables[0]}') is null and to_regprocedure('public.d1_load_issuance_observer(text,uuid,text)') is null`),'t');
 await t.test('effective inherited read/write and default ACL drift aborts all DDL',()=>{
 for(const inject of ['grant pg_read_all_data to authenticated;', 'create role app_q; grant pg_write_all_data to app_q;', 'create role app_q; alter default privileges grant update on tables to app_q;']){
 const r=db.install(inject); A.equal(r.status,1);A.equal(r.stderr,'ERROR:  unexpected_issuance_observer_acl\n');A.equal(db.sql(`select to_regclass('public.${tables[0]}') is null and to_regclass('public.${tables[1]}') is null and not exists(select from pg_roles where rolname='app_q')`),'t');A.equal(db.state(),baseline);}
 });
 A.equal(db.install().status,0); const snap=()=>hash(db.sql(`select jsonb_build_array(${tables.map(t=>`(select jsonb_agg(to_jsonb(x) order by to_jsonb(x)) from public.${t} x)`)})`)+db.state());
 const deny=(sql,code,msg,prefix='SET\n')=>{const before=snap();A.deepEqual(db.command(sql,role),{status:1,stdout:prefix,stderr:`ERROR:  ${msg}\n`});A.equal(snap(),before)};
 const err=(call,code,msg)=>deny(f.expectState(call,code),code,msg);
 const race=async(a,b,code,msg)=>{const r=await db.race(a,f.expectState(b,code),undefined,role);A.equal(r.waited,true);A.equal(r.first.status,0,r.first.stderr);A.deepEqual(r.second,{status:1,stdout:'SET\nSET\n',stderr:`ERROR:  ${msg}\n`})};
 await t.test('isolation denial cannot even bootstrap; direct tables closed',()=>{
 for(const call of [load(),commit(0,p)])deny(`begin isolation level repeatable read; ${f.expectState(call,'25000')}`,'25000','issuance_observer_isolation_required','SET\nBEGIN\n');
 for(const table of tables){A.equal(db.sql(`select relrowsecurity from pg_class where oid='public.${table}'::regclass`),'t');err(`(select count(*) from public.${table})`,'42501',`permission denied for table ${table}`)}
 });
 const rec=(l,i,patch={})=>record(l,i,l===899?T-1:T,patch), first=page(900,T,'0',[rec(899,1),rec(900,2,{memo_hash:f.memo('unknown')})]);
 await t.test('two first commits contend on absent state; losing page never enters storage',async()=>{
 const loser=page(900,T,'0',[rec(900,3)]);await race(`set local role service_role; ${f.select(commit(0,first))}`,commit(0,loser),'40001','issuance_observer_stale');
 A.deepEqual(db.events().map(r=>[r.operation_id,r.resolution,r.incident_id]),[[first.to_cursor,'unresolved',null]]);const x=db.read(load());A.deepEqual([x.cursor,x.version,x.coverage_complete],[first.to_cursor,'1',false]);A.equal(db.state(),baseline);
 });
 const rows=Array.from({length:50},(_,i)=>rec(900,i+3,{type:['incoming_payment','outgoing_payment','account_created','quarantined'][i%4],memo_hash:i===0?f.memo('amb'):i===4?f.memo('membership'):null}));const full=page(900,T,first.to_cursor,rows);
 await t.test('late invalid record rolls back earlier candidates and cursor; max page records admitted with original classification',()=>{
 db.sql(`alter table public.incidents drop constraint incidents_pkey; insert into public.incidents values ('amb','draft','${f.donor}'),('amb','draft','${f.donor}');`); const fin=db.state();
 for(const field of ['type','paging_token','operation_id','confirmed_at','ledger','transaction_hash']){const bad=structuredClone(full);bad.records[49][field]=null;err(commit(1,bad),'22023','invalid_issuance_observer_page')}
 for(const bad of [{...full,complete:true},{...full,records:[...rows,rows[49]]},{...full,to_cursor:'18446744073709551616'},{...full,records:[...rows.slice(0,49),{...rows[49],notes:''}]}])err(commit(1,bad),'22023','invalid_issuance_observer_page');
 A.equal(db.read(commit(1,full)).coverage_complete,false);A.deepEqual(db.events().map(r=>[r.resolution,r.incident_id]),[['unresolved',null],['ambiguous',null],['resolved','membership']]);A.equal(db.state(),fin);
 });
 const later=page(901,T+1,full.to_cursor);
 await t.test('checkpoint identity, version, event-alias rollback and empty completion',()=>{
 for(const bad of [{...later,closed_at:T},{...later,ledger_hash:full.ledger_hash},{...later,through_ledger:900}])err(commit(2,bad),'22023','invalid_issuance_observer_page');
 const mixed=page(901,T+1,full.to_cursor,[record(901,1,T+1),record(901,2,T+1)]);err(commit(2,mixed),'23505','issuance_observer_event_conflict');
 const x=db.read(commit(2,later));A.deepEqual([x.version,x.cursor,x.coverage_complete],['3',full.to_cursor,true]);
 });
 await t.test('live scope, first ledger and pool identity after observed waits; no adoption',async()=>{
 const x=db.read(load()), events=db.events(), later2=page(902,T+2,x.cursor);
 for(const [setup,restore,code,msg] of [[f.changeScope('revoke'),f.changeScope('enroll'),'42501','unauthorized_issuance_service_scope'],...[['first_ledger',899,900,'23505','issuance_observer_binding_conflict'],['pool',c.text(c.key(80)),c.text(scope.pool),'42501','unauthorized_issuance_service_scope']].map(([col,v,w,code,msg])=>[v,w].map(z=>`update public.d1_pools set ${col}=${z} where namespace='${scope.namespace}';`).concat([code,msg]))]){await race(setup,commit(3,later2),code,msg);db.sql(restore);A.deepEqual(db.read(load()),x);A.deepEqual(db.events(),events)}
 const s={...scope,actor:f.donor};db.sql(f.changeScope('enroll',s));err(commit(3,later2,s),'23505','issuance_observer_binding_conflict');
 });
}));
