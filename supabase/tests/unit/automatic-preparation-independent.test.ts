import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { TestnetPayments } from "../../functions/d1-custody/adapters.ts";
import { createAutomaticPreparation } from "../../functions/d1-custody/automatic-preparation.ts";

const donor = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
const pool = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
const issuer = "GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC";
const actor = "GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP";
const namespace = "A", incident = "North / lot 2", id = "eedcab31-8447-4554-baf2-06149a15fb20";
const hint = { transaction_hash: "0e".repeat(32), operation_id: "44015003", incident_id: incident };
const memo = createHash("sha256").update(`vaca.d1.donation.v1\n${incident}`).digest();
const time = "2024-02-29T23:59:57Z", deadline = "2024-03-01T00:04:57Z";
const payment = {transaction_hash:hint.transaction_hash, operation_id:hint.operation_id, donor,pool,
  amount:"19.0000001",asset:{type:"issued",code:"USDNORTH",issuer}};
const proof = {...payment,ledger:883,confirmed_at:Date.parse(time)/1000,memo_hash:memo.toString("hex")};
const receipt = {revision:1,state:"allocated",request_id:id,allocation:{state:"allocated",allocated_at:time,
  payment,allocated_amount:payment.amount,reservation:{state:"reserved",reserved_at:time,request_id:id,
  authorized_by:actor,request:{version:1,incident_id:incident,donor,asset:payment.asset,amount:payment.amount,
  beneficiary:issuer,deadline}}}};
type ResponsePair = {data:unknown,error:null|{code:string,message:string}};
function fixture(reply:()=>ResponsePair = ()=>({data:structuredClone(receipt),error:null}),
  opPatch:Record<string,unknown>={},txPatch:Record<string,unknown>={}) {
  const paths:string[]=[], calls:unknown[]=[];
  const reader = new TestnetPayments(async input=>{
    const path = new URL(String(input)).pathname; paths.push(path);
    if(path===`/operations/${hint.operation_id}`) return Response.json({id:hint.operation_id,
      transaction_hash:hint.transaction_hash,type:"payment",transaction_successful:true,from:donor,
      source_account:donor,to:pool,amount:payment.amount,asset_type:"credit_alphanum12",
      asset_code:payment.asset.code,asset_issuer:issuer,...opPatch});
    assert.equal(path,`/transactions/${hint.transaction_hash}`);
    return Response.json({hash:hint.transaction_hash,successful:true,ledger:883,operation_count:1,
      created_at:time,memo_type:"hash",memo:memo.toString("base64"),...txPatch});
  });
  const prepare=createAutomaticPreparation({actor,pool,namespace},{payments:reader,client:{
    rpc:(name,args)=>{calls.push([name,structuredClone(args)]);return Promise.resolve(reply());}}});
  return {reader,prepare,paths,calls};
}
const err=(code:string,status:number)=>({message:code,code,status});
Deno.test("original issued proof; explicit expired replay only, identical server receipt", async()=>{
  const f=fixture();assert.deepEqual(await f.reader.payment(hint.transaction_hash,hint.operation_id),proof);
  for(let n=1;n<=2;n++) {
    assert.deepEqual(await f.prepare(hint),receipt);assert.equal(f.calls.length,n);
    assert.deepEqual(f.calls[n-1],["d1_prepare_automatic",{p_actor:actor,p_namespace:namespace,p_pool:pool,
      p_incident_id:incident,p_proof:proof}]); assert.equal(f.paths.length,(n+1)*2);
  }
});
Deno.test("hint is not authority; failed binding cannot write",async()=>{
  const f=fixture(); for(const input of [null,{...hint,p_pool:pool},{...hint,request_id:id},
    {...hint,incident_id:""},{...hint,operation_id:"01"},{...hint,actor}])
    await assert.rejects(f.prepare(input),err("invalid_request",400));
  assert.deepEqual([f.paths.length,f.calls.length],[0,0]);
  for(const [op,tx,code] of [[{to:issuer},{},"payment_mismatch"],[{},{memo: btoa("X".repeat(32))},"payment_mismatch"],
    [{transaction_hash:"aa".repeat(32)},{},"unsupported_payment"],[{id:"2"},{},"unsupported_payment"],
    [{},{operation_count:2},"unsupported_payment"],[{amount:"0.0000000"},{},"unsupported_payment"]] as const){
    const g=fixture(undefined,op,tx);await assert.rejects(g.prepare(hint),err(code,422));
    assert.deepEqual([g.paths.length,g.calls.length],[2,0]);
    if(code==="unsupported_payment")await assert.rejects(g.reader.payment(hint.transaction_hash,hint.operation_id),err(code,422));
  }
});
Deno.test("one attempt on uncertain and explicit rejections",async()=>{
  for(const [code,message,status] of [["22023","deadline_expired",410],["42501","unauthorized_issuance_service_scope",403],
    ["23505","automatic_payment_conflict",409],["XX000","deadline_expired",503],["","disconnect",503]] as const){
    const f=fixture(()=>{if(!code)throw Error(message);return {data:null,error:{code,message}}});
    await assert.rejects(f.prepare(hint),err(status===503?"automatic_preparation_unknown":message,status));
    assert.equal(f.calls.length,1);
  }
});
for(const [label,change] of Object.entries<(r:typeof receipt)=>void>({
  deadline:r=>{r.allocation.reservation.request.deadline="2024-03-01T00:04:56Z"},
  issuer:r=>{r.allocation.payment.asset.issuer=pool}, amount:r=>{r.allocation.allocated_amount="19.0000000"},
  owner:r=>{r.allocation.reservation.authorized_by=issuer}, id:r=>{r.request_id="bad-id"},
  added:r=>{Object.assign(r,{claimable_balance_id:"unexpected"})},
  impossibleAllocationDate:r=>{r.allocation.allocated_at="2024-02-30T00:00:00Z"},
  impossibleReservationDate:r=>{r.allocation.reservation.reserved_at="2024-02-30T00:00:00Z"},
})){Deno.test(`persisted evidence rejects ${label}`,async()=>{
  const f=fixture(()=>{const r=structuredClone(receipt);change(r);return {data:r,error:null}});
  try{await assert.rejects(f.prepare(hint),err("automatic_preparation_unknown",503));}
  finally{assert.equal(f.calls.length,1)}
});}
