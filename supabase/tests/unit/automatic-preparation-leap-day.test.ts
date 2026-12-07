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
Deno.test("allocated receipt preserves leap-day offsets and microseconds in both journal timestamps", async () => {
  const expected = structuredClone(receipt);
  expected.allocation.reservation.reserved_at = "2024-02-29T20:29:58.123456-03:30";
  expected.allocation.allocated_at = "2024-02-29T19:00:00.654321-05:00";
  const f = fixture(() => ({ data: structuredClone(expected), error: null }));
  assert.deepEqual(await f.prepare(hint), expected);
  assert.equal(f.calls.length, 1);
});
