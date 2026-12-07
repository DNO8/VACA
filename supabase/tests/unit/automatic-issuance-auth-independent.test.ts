import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import { readAutomaticIssuanceConfiguration as load } from "../../functions/d1-custody/automatic-issuance-configuration.ts";
import { createAutomaticIssuanceHttp as make } from "../../functions/d1-custody/automatic-issuance-http.ts";
const pub=(b:number)=>StrKey.encodeEd25519PublicKey(Buffer.alloc(32,b));
const token=Buffer.alloc(32,251).toString('base64url'),pool=pub(78),actor=pub(99),namespace='abcdef10-1234-4321-8888-aaaaaaaaaaaa';
const flag='D1_AUTOMATIC_ISSUANCE_ENABLED', credential='D1_ISSUANCE_TRIGGER_TOKEN';
const cfg:Record<string,string|undefined>={[flag]:'true',D1_NAMESPACE:namespace,D1_POOL_PUBLIC_KEY:pool,D1_ISSUANCE_SERVICE_ACTOR:actor,[credential]:token};
const generic=(e:unknown)=>e instanceof Error && e.message==='automatic_issuance_configuration_unavailable' && e.cause===undefined && !String(e.stack).includes('reader confidential');
Deno.test('S2/S5 flag cutoff, binding, and reader failures at every consulted field',()=>{
 for(const value of [undefined,'false','0','TRUE']){const seen:string[]=[];const run=()=>load(k=>{seen.push(k);return value},'invalid');if(value===undefined||value==='false')assert.equal(run(),null);else assert.throws(run,generic);assert.deepEqual(seen,[flag]);}
 const seen:string[]=[];const c=load(k=>{seen.push(k);return cfg[k]},pool);assert.deepEqual(c,{actor,pool,namespace,token});assert.ok(Object.isFrozen(c));
 for(const fail of new Set(seen))assert.throws(()=>load(k=>{if(k===fail)throw new Error('reader confidential');return cfg[k]},pool),generic);
 const cases:Record<string,(string|undefined)[]>={D1_NAMESPACE:[undefined,namespace.replaceAll('-',''),namespace.toUpperCase()],D1_POOL_PUBLIC_KEY:[undefined,actor],D1_ISSUANCE_SERVICE_ACTOR:[undefined,pool,actor.slice(1)],D1_REFUND_SERVICE_ACTOR:[actor],[credential]:[undefined,token+'=',token.slice(0,-1)+'_',token.repeat(32)]};
 for(const k of ['D1_REFUND_TICK_TOKEN','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_ANON_KEY','SUPABASE_SECRET_KEY','SUPABASE_PUBLISHABLE_KEY'])cases[k]=[token];
 for(const [key,values] of Object.entries(cases))for(const v of values)assert.throws(()=>load(k=>k===key?v:cfg[k],pool),generic);
});
const url='https://test.invalid/wake',key='x-d1-issuance-token',auth={[key]:token};
const messages:Record<number,string>={200:'{"ok":true}',400:'invalid_request',401:'unauthorized',405:'method_not_allowed',413:'request_too_large',503:'issuance_tick_unavailable'};
async function check(res:Response,status:number){assert.equal(res.status,status);assert.deepEqual(Object.fromEntries(res.headers),{'content-type':'application/json','cache-control':'no-store',...(status===405?{allow:'POST'}:{})});assert.equal(await res.text(),status===200?messages[status]:JSON.stringify({error:messages[status]}));}
Deno.test('S2/S5/S7 no read or side effect on capability, method, credential and URL denials',async()=>{
 let calls=0,access=0;const runTick=async()=>{calls++};const h=make({token,runTick});
 async function deny(handle:typeof h,status:number,headers:HeadersInit=auth,method='POST',suffix=''){const req=new Request(url+suffix,{method,headers});Object.defineProperty(req,'body',{get(){access++;throw Error()}});await check(await handle(req),status);assert.deepEqual([access,calls],[0,0]);}
 for(const c of [undefined,{token:token+'=',runTick},{token,get runTick(){access++;return runTick}},{get token(){access++;return token},runTick},Object.create({token,runTick})])await deny(make(c),503);
 for(const m of ['PUT','HEAD','OPTIONS'])await deny(h,405,auth,m);
 const dup=new Headers(auth);dup.append(key,token);
 const deniedHeaders:HeadersInit[]=[dup,{}, {Authorization:'Bearer '+token,'x-d1-refund-token':token,apikey:token},{[key]:token.replace(/.$/,'_')},{[key]:token+'='},{[key]:Buffer.alloc(32,22).toString('base64url')}];for(const hs of deniedHeaders)await deny(h,401,hs);
 for(const suffix of ['?','#','?cursor=2','#proof'])await deny(h,400,auth,'POST',suffix);
});
Deno.test('S2/S5/S7 exact byte and JSON admission, captured authority, single callback after partial progress',async()=>{
 const journal:number[]=[];let partial=false;const c={token,runTick:async function(this:unknown,...args:unknown[]){assert.equal(this,undefined);assert.deepEqual(args,[]);journal.push(1);if(partial)throw Error('private journal');return {toJSON(){throw Error('private output')}}}};
 const h=make(c);c.token=Buffer.alloc(32,123).toString('base64url');c.runTick=async()=>{throw Error('changed')};
 async function send(body:BodyInit|null,status:number,delta=0,headers:HeadersInit=auth){const before=JSON.stringify(journal),n=journal.length;await check(await h(new Request(url,{method:'POST',body,headers})),status);assert.equal(journal.length,n+delta);if(!delta)assert.equal(JSON.stringify(journal),before);}
 await send('{}',401,0,{[key]:c.token});
 for(const b of [null,'','{} {}','[]','{ }'+String.fromCharCode(160),'{}'+String.fromCharCode(0),Uint8Array.of(123,125,192,128),Uint8Array.of(239,187,191,123,125),...['identity','cursor','proof'].map(k=>JSON.stringify({[k]:null}))])await send(b,400);
 const chunks=(n:number)=>new ReadableStream<Uint8Array>({start(c){for(const s of ['{',' '.repeat(1021),'}',' '.repeat(n)])c.enqueue(new TextEncoder().encode(s));c.close()}});
 await send(chunks(2),413);await send(chunks(1),200,1);partial=true;await send(' { } ',503,1);assert.deepEqual(journal,[1,1]);
});
