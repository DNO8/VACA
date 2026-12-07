const { test } = require('node:test');
const a = require('node:assert/strict');
const {createHash} = require('node:crypto');
const f = require('../fixtures/automatic-issuance-retirement.cjs');
const {select, reserve, retire, load, active, role, scope, expectState}=f;
test('T12 S2/S5: independent retirement boundary and RR snapshot fences',async t=>f.withDatabase(async db=>{
 const hash=()=>createHash('sha256').update(db.state()).digest('hex');
 const meta=()=>db.sql(`select jsonb_agg(to_jsonb(p)-'prosrc' order by oid) from pg_proc p where proname in ('d1_reserve_issuance_sequence','d1_reserve_issuance_sequence_automatic_core','d1_automatic_issuance')`);
 const before=meta(), seed=db.make(41), req=db.admit(511);
 db.json(select(f.rpc(req,'d1_register_issuance_intent')),role);
 const old=()=>[false,true].flatMap(m=>[reserve(req,'10',scope,m),reserve(seed.request,'10',scope,m)].map(x=>db.command(select(x),role)));
 const baseline=old();
 await t.test('pre-066 comparison, rollback on second pin and unexpected inherited ACL',()=>{
 for(const [inj,msg] of [[`alter function public.d1_reserve_issuance_sequence_automatic_core(uuid,text,text) rows 10;`,null],['create role indirect; grant indirect to anon; alter default privileges grant references on tables to indirect;','unexpected_d1_retirement_acl']]){
 const drift=msg?inj:`alter function public.d1_reserve_issuance_sequence_automatic_core(uuid,text,text) parallel restricted`+';';
 const h=hash(),r=db.install(drift);a.equal(r.status,1);a.equal(r.stderr,'ERROR:  '+(msg||'unexpected_d1_retirement_reservation_source')+'\n');a.equal(hash(),h);a.equal(meta(),before);
 }
 const r=db.install();a.equal(r.status,0,r.stderr);a.equal(r.stderr,'');a.equal(meta(),before);a.deepEqual(old(),baseline);
 });
 for(const auto of [false,true])await t.test(`${auto?'dispatcher':'admin'} stale snapshot, rollback and historical replay`,async()=>{
 const s=auto?db.make(42):seed, succ=auto?db.admit(512,s.s):req;
 if(auto)db.json(select(f.rpc(succ,'d1_register_issuance_intent',{},s.s)),role);
 const p=s.advance(910,undefined,[],s.record.pagingToken), call=retire(s.request,p,s.s), ns=s.s.namespace;
 const pool=()=>db.sql(`select to_jsonb(p), xmin::text from public.d1_pools p where namespace='${ns}'`), split=x=>x.split('|');
 const initial=pool(),h=hash();
 const rr=db.command('begin isolation level repeatable read; '+expectState(call,'25000'));a.deepEqual(rr,{status:1,stdout:'BEGIN\n',stderr:'ERROR:  issuance_retirement_isolation_required\n'});a.equal(hash(),h);
 db.sql(`begin; ${select(call)} rollback;`);a.equal(pool(),initial);a.equal(hash(),h);
 const successor=n=>reserve(succ,n,s.s,auto);
 const race=await db.race(select(call),`begin isolation level repeatable read; select 1; ${expectState(successor('10'),'40001')}`,undefined,role);
 a.equal(race.waited,true);a.equal(race.first.status,0,race.first.stderr);a.deepEqual(race.second,{status:1,stdout:'SET\nSET\nBEGIN\n1\n',stderr:'ERROR:  could not serialize access due to concurrent update\n'});
 const after=pool();a.equal(split(after)[0],split(initial)[0]);a.notEqual(split(after)[1],split(initial)[1]);a.equal(db.sql(select(active(s.s))),'');
 a.equal(db.sql(`select consumed_sequence from public.d1_issuance_retirement_floors where namespace='${ns}'`),'11');
 db.reject(successor('10'),'issuance_sequence_below_retirement_floor','55000',role);
 const next=db.json(select(successor('11')),role);a.equal(next.transaction_sequence,'12');const receipt=db.json(select(load(s.request,s.s)));a.deepEqual(receipt.observation,p);
 const stored=hash();a.deepEqual(db.json(select(call)),receipt);a.deepEqual(db.json(select(reserve(s.request,'10',s.s,auto)),role),s.reservation);a.equal(hash(),stored);
 db.reject(retire(s.request,{...p,lastModifiedLedger:902},s.s),'issuance_retirement_conflict','23505');
 db.reject(reserve(s.request,'11',s.s,auto),'issuance_sequence_conflict','23505',role);
 a.deepEqual(db.json(select(active(s.s))),next);
 const rev=await db.race(f.changeScope('revoke',s.s),expectState(call,'42501'));a.equal(rev.waited,true);a.equal(rev.second.stderr,'ERROR:  unauthorized_issuance_service_scope\n');db.reject(load(s.request,s.s),'unauthorized_issuance_service_scope','42501');
 });
 await t.test('unknown owner stays busy despite later aligned head',()=>{
 const s=db.make(43,'unknown'),succ=db.admit(513,s.s);db.json(select(f.rpc(succ,'d1_register_issuance_intent',{},s.s)),role);
 db.reject(retire(s.request,s.proof,s.s),'issuance_retirement_evidence_conflict','23505');db.reject(reserve(succ,'100',s.s,true),'issuance_source_busy','55000',role);a.deepEqual(db.json(select(active(s.s))),s.reservation);
 });
}));
