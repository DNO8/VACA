const test = require('node:test');
const a = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-preparation-cores.cjs');
const svc = 'service_role', i = f.request(1).incident_id;
const scope = `'${f.actor}','${f.namespace}','${f.pool}'`;
const proof = (n,c) => ({...f.payment(n),ledger:f.activationLedger,confirmed_at:c,memo_hash:f.memo});
const auto = p => `select d1_prepare_automatic(${scope},'${i}',${f.jsonb(p)});`;
const manual = (n,c) => f.prepare(f.input(n,c,{authorized_by:f.admin}), 'd1_prepare');
const migration = name => readFileSync(path.join(__dirname,'../../migrations',name),'utf8');
const error = m => ({status:1, stdout:'SET\n', stderr:`ERROR:  ${m}\n`});
test('T7: S2/S4/S5, arbitration and admission transaction boundary', async () => f.withDatabase(async db => {
  a.deepEqual(db.attemptMigration(), {status:0,stdout:'',stderr:''});
  db.sql(migration('062_d1_issuance_service_scope.sql'));
  db.sql(f.activate());
  const c = db.confirm();
  const baseline = () => db.command(manual(701,c),svc);
  const result = baseline(), b = db.snapshot();
  a.equal(result.status,0); a.equal(result.stderr,''); a.equal(db.snapshot(),b);
  db.sql(migration('063_d1_automatic_preparation_admission.sql'));
  a.deepEqual(baseline(),result); a.equal(db.snapshot(),b);
  const snap = () => JSON.stringify([db.snapshot(),...['d1_automatic_preparations','d1_issuance_service_scopes'].map(t=>db.sql(`select jsonb_agg(to_jsonb(x) order by to_jsonb(x)) from ${t} x`))]);
  const reject = (q,m) => {const before=snap(); a.deepEqual(db.command(q,svc),error(m)); a.equal(snap(),before);};
  reject(auto(proof(702,c)), 'unauthorized_issuance_service_scope');
  for (const r of [svc,'anon','authenticated','fixture_ungranted']) {
    a.equal(db.sql(`select has_function_privilege('${r}','d1_prepare_automatic(text,uuid,text,text,jsonb)','execute'),has_function_privilege('${r}','d1_prepare_automatic_core(jsonb)','execute'),has_table_privilege('${r}','d1_automatic_preparations','select,insert,update,delete,truncate,references,trigger')`), `${r===svc?'t':'f'}|f|f`);
  }
  db.sql(`select d1_enroll_issuance_service_scope(${scope})`);
  // Inject a late provenance rejection after the canonical core has succeeded.
  db.sql("alter table d1_automatic_preparations add constraint fixture_reject check (operation_id <> '702')");
  reject(auto(proof(702,c)), 'new row for relation "d1_automatic_preparations" violates check constraint "fixture_reject"');
  db.sql('alter table d1_automatic_preparations drop constraint fixture_reject');
  // Hold each winner open across the competing RPC; snapshot expected committed state
  // inside the winner and compare with final state, including failed-lane reservations.
  const inside = `select jsonb_build_array(fixture_preparation_snapshot(),(select jsonb_agg(to_jsonb(x) order by to_jsonb(x)) from d1_automatic_preparations x),(select jsonb_agg(to_jsonb(x) order by to_jsonb(x)) from d1_issuance_service_scopes x));`;
  for (const manualFirst of [true,false]) {
    const n=manualFirst?703:704, p=proof(n,c), m=manual(n,c);
    const w=db.concurrent(`begin; set application_name='race${n}'; set role service_role; ${manualFirst?m:auto(p)} reset role; ${inside} select pg_sleep(2); commit;`);
    await db.waitForSleep(`race${n}`);
    const l=db.concurrent(manualFirst?auto(p):m,svc);
    const [win,lose]=await Promise.all([w,l]); a.equal(win.status,0); a.equal(win.stderr,'');
    a.deepEqual(lose,error(manualFirst?'automatic_payment_conflict':'donation_capacity_exceeded'));
    a.equal(win.stdout.split('\n').find(x=>x.startsWith('[{')),db.sql(inside));
  }
  const p=proof(705,db.confirm(294)); const first=db.command(auto(p),svc);
  a.equal(first.status,0); a.equal(first.stderr,''); const receipt=JSON.parse(first.stdout.slice(4));
  const read=()=>db.json(`select input from d1_preparations where request_id='${receipt.request_id}'`);
  a.deepEqual(read().request,f.request(p.confirmed_at)); a.equal(read().authorized_by,f.actor);
  db.sql(`update incidents set stellar_pubkey='${f.donor}' where incident_id='${i}'; select pg_sleep(6.1);`);
  a.ok(db.confirm(0)>=p.confirmed_at+300);
  const before=snap(); a.deepEqual(db.command(auto(p),svc),first); a.equal(snap(),before);
  a.deepEqual(read().request,f.request(p.confirmed_at));
  db.sql(`select d1_revoke_issuance_service_scope(${scope})`);
  reject(auto(p),'unauthorized_issuance_service_scope');
}));
