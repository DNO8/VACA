const test = require('node:test');
const A = require('node:assert/strict');
const {withDatabase,input,prepare,activate,actor,admin,donor,id,payment,request,reserve,allocate,historicalPool} = require('../fixtures/automatic-preparation-cores.cjs');
const clean = {status:0,stdout:'',stderr:''};
test('S2/S4/S5: cross-lane replay, isolation, capacity and canonical body parity',()=>withDatabase(async d=>{
  const service='service_role', now=d.confirm(), manual=v=>prepare(v,'d1_prepare');
  const hist=payment(300,{pool:historicalPool});
  d.json(reserve(300,admin,request(now),'reserve_release_request'),service);
  const oldSql=allocate(300,admin,hist,historicalPool,'allocate_donation_to_release_request');
  const legacy=d.command(oldSql,service); A.equal(legacy.status,0);
  d.json(activate(),service);
  const m=input(301,now,{authorized_by:admin}), before=d.command(manual(m),service); A.equal(before.status,0);
  const neg=()=>d.rejected(manual({...m,authorized_by:actor}),'unauthorized_admin_wallet',service); neg();
  const names=['reserve_release_request','d1_allocate_donation_private','d1_prepare'];
  const cores=['d1_reserve_release_automatic_core','d1_allocate_donation_automatic_core','d1_prepare_automatic_core'];
  const sources=ns=>d.json(`select jsonb_object_agg(proname,prosrc) from pg_proc where pronamespace='public'::regnamespace and proname in (${ns.map(x=>`'${x}'`).join(',')})`);
  const catalog=()=>d.sql(`select md5(jsonb_agg(to_jsonb(p) order by oid)::text) from pg_proc p where pronamespace='public'::regnamespace and proname not like '%automatic_core'`);
  const orig=sources(names), cat=catalog(), rows=d.snapshot();
  for(const drift of ['alter function public.d1_prepare(jsonb) cost 110;',`do $drift$ begin execute replace(pg_get_functiondef('public.donation_payment_content(jsonb)'::regprocedure),'begin','begin '); end $drift$;`]) {
    A.deepEqual(d.attemptMigration(drift),{status:1,stdout:'',stderr:'ERROR:  unexpected_d1_automatic_core_source\n'});
    A.equal(catalog(),cat); A.equal(d.snapshot(),rows); A.equal(d.sql("select count(*) from pg_proc where proname like '%automatic_core'"),'0');
  }
  A.deepEqual(d.attemptMigration(),clean); A.equal(catalog(),cat); neg();
  A.deepEqual(d.command(manual(m),service),before); A.deepEqual(d.command(oldSql,service),legacy); A.equal(d.snapshot(),rows);
  const bodies=sources(cores);
  for(let i=0;i<3;i++) {
    let b=orig[names[i]].replace(/    (?:-- Share lock[^\n]*\n    )?(?:if not exists \(select 1 from public\.admin_wallets[^\n]* then|perform 1 from public\.admin_wallets[^\n]*;\n    if not found then)\n        raise exception 'unauthorized_admin_wallet' using errcode = '42501';\n    end if;\n/,'');
    if(i===2) b=b.replace('public.reserve_release_request(',`public.${cores[0]}(`).replace('public.d1_allocate_donation_private(',`public.${cores[1]}(`);
    A.notEqual(b,orig[names[i]]); A.equal(bodies[cores[i]],b);
  }
  A.equal(d.sql(`select count(*) from pg_proc p cross join pg_roles r where proname like '%automatic_core' and rolname in ('anon','authenticated','service_role','fixture_ungranted') and has_function_privilege(r.oid,p.oid,'EXECUTE')`),'0');
  const v=input(302,now); d.rejected(prepare({...v,request:{...v.request,beneficiary:donor}}),'beneficiary_mismatch');
  d.rejected(prepare(input(302,d.confirm(301))),'deadline_expired');
  const locker=d.concurrent(`begin;set local application_name='mixed_lane';${prepare(v)}select pg_sleep(2);commit;`);
  await d.waitForSleep('mixed_lane'); const rival=input(303,now,{payment:v.payment,authorized_by:admin});
  const loss=await d.concurrent(manual(rival),service); A.equal((await locker).status,0); A.deepEqual(loss,{status:1,stdout:'SET\n',stderr:'ERROR:  donation_capacity_exceeded\n'});
  const after=d.observe(), old=JSON.parse(rows); for(const k of ['reservations','allocations','preparations','payments']) {
    const newRows=after[k].filter(x=>k==='payments'?x.operation_id==='302':x.request_id===id(302)); A.equal(newRows.length,1); A.deepEqual(after[k].filter(x=>!newRows.includes(x)),old[k]);
    if(k==='payments') A.equal(newRows[0].allocated_stroops,20000000); else A.equal((newRows[0].input||newRows[0]).authorized_by,actor);
  }
  for(const k of ['admins','pools','fences']) A.deepEqual(after[k],old[k]);
  d.rejected(prepare({...rival,payment:{...v.payment,amount:'2.0000001'}}),'historical_payment');
  d.rejected(manual({...v,authorized_by:admin}),'idempotency_conflict',service);
}));
