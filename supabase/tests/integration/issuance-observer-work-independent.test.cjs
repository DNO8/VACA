'use strict';
const test = require('node:test');
const a = require('node:assert/strict');
const f = require('../fixtures/issuance-observer-work.cjs');
const { scope, canonical: c, role, select, pick, report, table } = f;
const invalid = ['22023','invalid_issuance_observer_progress'];
const stale = ['40001','issuance_observer_work_stale'];
const denied = ['42501','unauthorized_issuance_service_scope'];
const binding = ['23505','issuance_observer_binding_conflict'];
const eq = a.deepStrictEqual;
const empty = status => ({kind:'d1_issuance_observer_work',revision:1,status,work:null});

test('069: independent public scheduling, ownership and evidence boundaries', {timeout:165000}, async () => f.withDatabase(async db => {
  const open = n => { const s = {...scope,namespace:f.id(100+n),pool:c.key(n)}; db.sql(f.activate(s.pool,s.namespace)+f.changeScope('enroll',s)); return s; };
  // Hash complete logical rows on the server. Include manual, B and every other public table,
  // plus nontransactional sequence counters. No B RPC or financial lease is needed.
  function digestExpr(filter="true") {
    const names=db.json(`select jsonb_agg(quote_ident(tablename) order by tablename) from pg_tables where schemaname='public' and (${filter})`);
    return `md5(jsonb_build_array(${names.map(n=>`(select md5(coalesce(jsonb_agg(to_jsonb(x) order by to_jsonb(x))::text,'[]')) from public.${n} x)`).join(',')},(select jsonb_agg(to_jsonb(s) order by sequencename) from pg_sequences s where schemaname='public'))::text)`;
  }
  // Avoid PostgreSQL's variadic argument limit even if the schema grows: one digest per relation above, current baseline <100 relations.
  const fin=digestExpr("tablename not like 'd1_issuance_observer_%'");
  const hash=x=>db.sql(select(x));
  const legacy=()=>db.command(select(f.active(scope)),role);
  const old=db.event(750,db.confirm(285)), past=open(57);
  const oldId=db.admit(old,'membership',past);
  db.publish([old],past);
  const oldEvent=JSON.stringify(db.events());
  const manual=db.scenario();
  const at=db.confirm(1), events=[751,752,753,754,755].map(n=>db.event(n,at));
  events[0].memo_hash=f.memo('two rows'); events[1].memo_hash=f.memo('later');
  const m=manual.prepare(753,41,at,events[2].operation_id);
  const alternate={...scope,actor:f.donor}; db.sql(f.changeScope('enroll',alternate));
  db.admit(events[3],'membership',alternate);
  db.sql(`alter table public.incidents drop constraint incidents_pkey; insert into public.incidents values ('two rows','vaquita','${f.donor}'),('two rows','vaquita','${f.beneficiary}');`);
  db.publish(events); const baseline=hash(fin), legacyBefore=legacy(); a.equal(legacyBefore.status,0); a.equal(legacyBefore.stderr,'');
  const ddlNames=`select count(*) from pg_proc where pronamespace='public'::regnamespace and proname in ('d1_select_issuance_observer_work','d1_record_issuance_observer_progress','d1_issuance_observer_work_core')`;
  a.equal(db.sql(ddlNames),'0'); a.equal(db.sql(`select to_regclass('${table}') is null`),'t');
  const ddlTags='SET\nCREATE TABLE\nCREATE INDEX\nCREATE INDEX\nALTER TABLE\nREVOKE\nCREATE FUNCTION\nCREATE FUNCTION\nCREATE FUNCTION\nREVOKE\nGRANT\n';
  for(const [sql,tag] of [['alter default privileges grant execute on functions to fixture_ungranted;','ALTER DEFAULT PRIVILEGES'],['grant pg_read_all_data to fixture_ungranted;','GRANT ROLE']]) {
    const acl=()=>db.sql(`select jsonb_build_array((select jsonb_agg(to_jsonb(x) order by oid) from pg_default_acl x),(select jsonb_agg(to_jsonb(x) order by oid) from pg_auth_members x))`), before=acl();
    eq(db.install(sql),{status:1,stdout:`BEGIN\n${tag}\n${ddlTags}`,stderr:'ERROR:  unexpected_issuance_observer_work_acl\n'});
    a.equal(acl(),before); a.equal(db.sql(ddlNames),'0'); a.equal(db.sql(`select to_regclass('${table}') is null`),'t'); a.equal(hash(fin),baseline);
  }
  eq(db.install(),{status:0,stdout:`BEGIN\n${ddlTags}DO\nCOMMIT\n`,stderr:''}); eq(legacy(),legacyBefore); a.equal(hash(fin),baseline);
  const all=digestExpr(), digest=()=>hash(all);
  function reject(call,[code,msg],user=role) { const before=digest(); eq(db.command(f.expectState(call,code),user),{status:1,stdout:'SET\n',stderr:`ERROR:  ${msg}\n`}); a.equal(digest(),before); }
  const pull=s=>db.read(pick(s));
  function selected(s,e) { const r=pull(s); a.equal(r.status,'selected'); const w=r.work; eq([w.operation_id,w.transaction_hash,w.memo_hash,w.ledger,w.confirmed_at],[e.operation_id,e.transaction_hash,e.memo_hash,e.ledger,e.confirmed_at]); return w; }
  function update(s,w,phase,id=null) {const r=db.read(report(w,phase,id,s)); eq([r.status,r.work.operation_id,r.work.version],['recorded',w.operation_id,String(BigInt(w.version)+1n)]);return r.work;}
  const owner=s=>db.sql(`select request_id from public.d1_active_issuance_sequences where namespace='${s.namespace}'`);
  const immutable=JSON.stringify(db.events());
  for(const [s,err] of [[alternate,binding],[{...scope,pool:past.pool},denied],[{...scope,namespace:past.namespace},denied]]) reject(pick(s),err);
  reject(pick(scope),['42501','permission denied for function d1_select_issuance_observer_work'],'authenticated');
  reject(`(select count(*) from ${table})`,['42501','permission denied for table d1_issuance_observer_work']);
  const beforeTime=db.sql('select clock_timestamp()');
  const ambiguous=selected(scope,events[0]); eq([ambiguous.version,ambiguous.disposition,ambiguous.incident_id],['1','ambiguous',null]);
  a.equal(db.sql(`select count(*)=1 and bool_and(due_at between '${beforeTime}'::timestamptz+interval '30 seconds' and clock_timestamp()+interval '30 seconds') from ${table}`),'t');
  let unresolved=selected(scope,events[1]); eq([unresolved.incident_id,unresolved.disposition],[null,'unresolved']);
  for(const e of events.slice(2,4)){const z=selected(scope,e); eq([z.disposition,z.request_id,z.attempt_id,z.due_at],['manual_review',null,null,null]);}
  let w=selected(scope,events[4]); eq([w.disposition,w.incident_id],['ready','membership']); eq(pull(scope),empty('idle')); a.equal(hash(fin),baseline);
  const cooling=[ambiguous,unresolved,w];
  const deadlines=cooling.map(x=>`${c.text(x.due_at)}::timestamptz`);
  const waitMs=Number(db.sql(`select ceil(1000 * extract(epoch from greatest(${deadlines.join(',')}) - clock_timestamp()))`));
  a.ok(Number.isSafeInteger(waitMs) && waitMs<=30000,'invalid database cooldown');
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,waitMs)+10));
  const again=cooling.map((prior,i)=>{
    const next=selected(scope,events[[0,1,4][i]]);
    eq([next.version,next.disposition,next.incident_id],[String(BigInt(prior.version)+1n),prior.disposition,prior.incident_id]);
    a.equal(hash(fin),baseline); return next;
  });
  [,unresolved,w]=again;
  eq(pull(scope),empty('idle')); a.equal(hash(fin),baseline);
  db.sql(`insert into public.incidents values ('later','vaquita','${f.beneficiary}');`);
  unresolved=update(scope,unresolved,'retry'); eq([unresolved.incident_id,unresolved.disposition],['later','ready']);
  db.sql(`delete from public.incidents where incident_id in ('membership','later');`);
  unresolved=update(scope,unresolved,'retry'); eq([unresolved.incident_id,unresolved.disposition],['later','unresolved']);
  a.ok(db.confirm(0)>=old.confirmed_at+300); const financial=hash(fin), recovered=selected(past,old);
  eq([recovered.request_id,recovered.incident_id,recovered.disposition,recovered.cb_seen],[oldId,'membership','ready',false]);
  reject(report(recovered,'pre_admission_expired',null,past),invalid); a.equal(hash(fin),financial); a.equal(JSON.stringify(db.events()),immutable); a.ok(JSON.parse(oldEvent).some(e=>e.operation_id===old.operation_id));
  db.sql(`insert into public.incidents values ('membership','vaquita','${f.beneficiary}');`);
  const raw=(id,v,body)=>`public.d1_record_issuance_observer_progress(${[scope.actor,scope.namespace,scope.pool,id,v].map(c.text).join(',')},${f.jsonb(body)})`;
  for(const [id,v,b] of [[w.operation_id,'00',{phase:'retry',request_id:null}],[w.operation_id,'9223372036854775808',{phase:'retry',request_id:null}],['18446744073709551616','1',{phase:'retry',request_id:null}],[w.operation_id,w.version,{phase:'retry'}],[w.operation_id,w.version,{phase:'retry',request_id:null,due_at:null}],[w.operation_id,w.version,{phase:'retry',request_id:oldId}],[w.operation_id,w.version,{phase:'cb_observed',request_id:null}],[w.operation_id,w.version,[]]]) reject(raw(id,v,b),invalid);
  reject(report(w,'retry',null,scope,'9223372036854775807'),stale); reject(report(recovered,'retry',null,scope),denied);
  // The winner emits its own in-transaction snapshot immediately before releasing the lock.
  async function race(first,second,[code,msg]) { const r=await db.race(`${first} select ${all};`,f.expectState(second,code),undefined,role); a.equal(r.waited,true); a.equal(r.first.status,0,r.first.stderr); a.equal(r.first.stderr,''); eq(r.second,{status:1,stdout:'SET\nSET\n',stderr:`ERROR:  ${msg}\n`}); const winners=r.first.stdout.match(/^[a-f0-9]{32}$/gm); eq(winners,[digest()]); }
  await race(f.changeScope('revoke',scope),report(w,'retry',null,scope),denied); db.sql(f.changeScope('enroll',scope));
  await race(`update public.d1_pools set first_ledger=901 where namespace='${scope.namespace}';`,report(w,'retry',null,scope),binding); db.sql(`update public.d1_pools set first_ledger=900 where namespace='${scope.namespace}';`);
  await race(`set local role ${role}; select ${report(w,'retry',null,scope)}; reset role;`,report(w,'retry',null,scope),stale);
  db.json(manual.rpc('d1_register_issuance_intent',753),role); db.json(select(f.reserve(m.request_id,'10')),role);
  const held=digest(); eq(pull(scope),empty('held')); a.equal(digest(),held); a.equal(owner(scope),m.request_id);
  const expiredScope=open(59), ex=db.event(759,db.confirm(301)); db.publish([ex],expiredScope); const frozen=hash(fin); const expired=selected(expiredScope,ex); eq([expired.disposition,expired.request_id,expired.due_at],['expired_unprepared',null,null]); eq(pull(expiredScope),empty('idle')); a.equal(hash(fin),frozen);
  for(const [n,mode] of [[60,'seen-first'],[61,'retire-first'],[62,'failed']]) {
    const s=open(n), time=db.confirm(1), earlier=db.event(1000+n,time), main=db.event(2000+n,time);
    // Earlier donation deliberately has the later owner's *issuance* hash; it is not its payment or attempt.
    const id=db.admit(main,'membership',s), other=db.admit(earlier,'membership',s), j=db.journal(n,main,id,s);
    j.reserve(); const unknown=hash(fin); eq(pull(s),empty('held')); a.equal(hash(fin),unknown);
    db.publish([earlier,main],s); const immutableNow=JSON.stringify(db.events()), reserved=hash(fin);
    let z=selected(s,main); eq([z.request_id,z.attempt_id,z.outcome,z.retired,z.cb_seen],[id,null,null,false,false]); eq(pull(s),empty('held'));
    reject(report(z,'cb_observed',id,s),invalid); reject(report(z,'history_pending',other,s),invalid); a.equal(hash(fin),reserved);
    j.attempt(); const claimed=hash(fin); z=update(s,z,'history_pending',id); eq([z.attempt_id,z.last_phase,z.outcome],[f.id(n),'attempt_pending',null]); reject(report(z,'included_unobserved',id,s),invalid); a.equal(hash(fin),claimed);
    j.outcome(mode==='failed'); const included=hash(fin);
    if(mode==='failed') { reject(report(z,'cb_observed',id,s),invalid); z=update(s,z,'history_pending',id); eq([z.disposition,z.last_phase,z.outcome,z.cb_seen,z.retired],['manual_review','issuance_failed','failed',false,false]); eq(pull(s),empty('held')); a.equal(owner(s),id); }
    else {
      z=update(s,z,'submission_unknown',id); eq([z.last_phase,z.outcome,z.cb_seen,z.retired,z.disposition],['included_unobserved','success',false,false,'ready']);
      if(mode==='seen-first') { z=update(s,z,'cb_observed',id); z=update(s,z,'discovery_pending',id); eq([z.cb_seen,z.last_phase,z.disposition,z.retired],[true,'cb_observed','ready',false]); }
      a.equal(owner(s),id); a.equal(hash(fin),included); j.retire();
      db.json(select(f.rpc(other,'d1_register_issuance_intent',{},s)),role); db.json(select(f.rpc(other,'d1_reserve_issuance_sequence',{p_observed_account_sequence:'12'},s)),role);
      const successor=hash(fin); z=update(s,z,'history_pending',id); a.equal(z.retired,true);
      if(mode==='retire-first') { eq([z.cb_seen,z.last_phase,z.disposition],[false,'included_unobserved','ready']); z=update(s,z,'cb_observed',id); }
      eq([z.retired,z.cb_seen,z.disposition,z.last_phase,z.due_at],[true,true,'complete','cb_observed',null]); reject(report(z,'retry',null,s),stale);
      const next=selected(s,earlier); eq([next.request_id,next.attempt_id,next.outcome,next.retired,next.cb_seen],[other,null,null,false,false]); reject(report(next,'cb_observed',other,s),invalid); a.equal(owner(s),other); a.equal(hash(fin),successor);
    }
    if(mode==='failed') a.equal(hash(fin),included); a.equal(JSON.stringify(db.events()),immutableNow);
  }
}));
