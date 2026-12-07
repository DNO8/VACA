const [a,b,p,q,r]=['GAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBBKGO', 'GAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCF6M', 'GAJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBFVWL', 'GAJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRG2OJ', 'GAKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIVGE'];
const {test}=require('node:test'), assert=require('node:assert/strict');
const {isolated}=require('../fixtures/issuance-service-scope.cjs');
const {createHash}=require('node:crypto');
test('S2/S5: capability rollback, admission lifetime and legacy boundary',async t=>{
 const d=await isolated(t), n='00000000-0000-4000-8000-000000000901',m=n.replace(/1$/,'2');
 const args=(x=a,y=n,z=p)=>`'${x}','${y}','${z}'`;
 const call=(f,...v)=>`select d1_${f}_issuance_service_scope(${args(...v)})`;
 const refund=x=>`select d1_assert_refund_service_scope_private(${args(x)})`;
 const manual=`select d1_register_issuance_intent('${n}','${a}')`;
 const old=d.tables(), defs=d.definitions(); let tables=old;
 const hash=()=>createHash('sha256').update(d.snapshot(tables)).digest('hex');
 const deny=(sql,msg,code)=>{const before=hash(); for(const [v,e] of [['terse',msg],['sqlstate',code]]){
 assert.deepEqual(d.raw(sql,v),{status:1,stdout:'',stderr:`ERROR:  ${e}\n`});assert.equal(hash(),before);}};
 const no=(...v)=>deny(call('require',...v),'unauthorized_issuance_service_scope','42501');
 d.sql(`select d1_activate_pool('${n}','${p}',11);select d1_activate_pool('${m}','${q}',12);select d1_enroll_refund_service_scope(${args(b)})`);
 deny(manual,'unauthorized_admin_wallet','42501');deny(refund(a),'unauthorized_admin_wallet','42501');const yes=d.sql(refund(b));assert.equal(yes,'\n');
 const base=hash(); d.applyScope(); assert.equal(hash(),base);const after=d.definitions(); for(const f of Object.keys(defs))assert.deepEqual(after[f],defs[f],f);
 tables=d.tables();assert.equal(d.sql('select count(*) from d1_issuance_service_scopes'),'0\n');
 for(const role of ['anon','authenticated','service_role','outsider']){
 assert.equal(d.sql(`select bool_or(has_table_privilege('${role}','d1_issuance_service_scopes',x)) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) x`),'f\n');
 for(const f of ['require','revoke','enroll'])assert.equal(d.sql(`select has_function_privilege('${role}','d1_${f}_issuance_service_scope(text,uuid,text)','EXECUTE')`),'f\n');}
 no(a);no(b);no(p);deny(call('enroll',q),'invalid_issuance_service_scope','22023');
 assert.equal(d.sql(`begin;${call('enroll')};rollback`),'BEGIN\nenrolled\nROLLBACK\n');no();
 for(let i=0;i<2;i++)assert.equal(d.sql(call('enroll')),'enrolled\n');
 no(a,m,q);no(a,n,q);assert.equal(d.sql(call('require')),'\n');deny(manual,'unauthorized_admin_wallet','42501');deny(refund(a),'unauthorized_admin_wallet','42501');assert.equal(d.sql(refund(b)),yes);
 const pending=d.session('admission',`begin;${call('require')};${d.hold('gate')} rollback`);await d.sleeping('admission');
 const rebind=`update d1_pools set pool='${r}' where namespace='${n}'`;
 for(const statement of [call('revoke'),call('enroll'),rebind]){const h=hash();assert.deepEqual(d.raw(`set lock_timeout='120ms';${statement}`,'sqlstate'),{status:1,stdout:'SET\n',stderr:'ERROR:  55P03\n'});assert.equal(hash(),h);}
 d.release('gate');assert.deepEqual(await pending,{status:0,signal:null,stderr:'',stdout:'SET\nBEGIN\n\n\nROLLBACK\n'});
 assert.equal(d.sql(rebind),'UPDATE 1\n');no();no(a,n,r);for(let i=0;i<2;i++)assert.equal(d.sql(call('revoke')),'revoked\n');
 d.sql(`update d1_pools set pool='${p}' where namespace='${n}'`);no();tables=old;assert.equal(hash(),base);
});
