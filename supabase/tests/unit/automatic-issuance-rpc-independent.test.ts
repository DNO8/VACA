import { deepStrictEqual as eq, strictEqual as same, rejects } from "node:assert/strict";
import { CustodyDatabase } from "../../functions/d1-custody/adapters.ts";
import { createAutomaticIssuanceRpc as bind } from "../../functions/d1-custody/automatic-issuance-rpc.ts";

type Args = Record<string, unknown>;
const ctx = {actor:"service", pool:"pool", namespace:"ns", request_id:"rq"};
const ok = {data:{ack:true}, error:null};
const failure = (code:string, message:string) => ({data:null, error:{code,message}});
const invalid = failure("22023", "invalid_automatic_issuance_arguments");
const denied = failure("42501", "unauthorized_issuance_service_scope");
// Original argument types from 064, checked against 065's fixed dispatch arms.
const inventory: [string, string, Args][] = [
  ["d1_register_issuance_intent", "p_request_id", {}],
  ["d1_reserve_issuance_sequence", "p_request_id", {p_observed_account_sequence: "fixture"}],
  ["d1_load_active_issuance_sequence", "p_namespace", {}],
  ["d1_load_unsigned_transaction", "p_request_id", {}],
  ["d1_save_unsigned_transaction", "p_request_id", {p_unsigned_xdr: "fixture", p_transaction_hash: "fixture"}],
  ["d1_load_issuance_fee_commitments", "p_request_id", {}],
  ["d1_record_issuance_fee_commitment", "p_request_id", {p_issuance_fee_stroops: "fixture", p_future_refund_fee_stroops: "fixture"}],
  ["d1_load_initial_financial_observation", "p_request_id", {p_snapshot_hash: "fixture"}],
  ["d1_record_initial_financial_observation", "p_request_id", {p_snapshot: [null, { id: 3 }]}],
  ["d1_record_fresh_initial_financial_observation", "p_request_id", {p_snapshot: [null, { id: 3 }]}],
  ["d1_load_signed_transaction", "p_request_id", {}],
  ["d1_record_signed_transaction", "p_request_id", {p_snapshot_hash: "fixture", p_signed_xdr: "fixture"}],
  ["d1_load_submission_attempt", "p_request_id", {}],
  ["d1_claim_submission_attempt", "p_request_id", {p_snapshot_hash: "fixture", p_attempt_id: "00000000-0000-4000-8000-000000000123"}],
  ["d1_load_issuance_outcome", "p_request_id", {}],
  ["d1_record_issuance_outcome", "p_request_id", {p_observed_outcome: [null, { id: 3 }]}],
  ["d1_load_discovery_checkpoint", "p_namespace", {}],
  ["d1_record_discovery_page", "p_namespace", {p_page: [null, { id: 3 }]}],
  ["d1_load_discovery_state", "p_namespace", {}],
  ["d1_load_operating_credit", "p_namespace", {p_operation_id: "fixture"}],
  ["d1_record_operating_credit", "p_namespace", {p_observation: [null, { id: 3 }]}],
  ["d1_load_transaction_history_state", "p_namespace", {}],
  ["d1_record_transaction_page", "p_namespace", {p_page: [null, { id: 3 }]}],
  ["d1_list_transaction_records", "p_namespace", {p_after: "fixture", p_limit: 7}],
  ["d1_load_operating_credit_state", "p_namespace", {}],
  ["d1_list_operating_credits", "p_namespace", {p_after: "fixture", p_limit: 7}],
];
function fixture() {
  const calls: [string, Args][] = [];
  const context = {...ctx};
  const backend = {async rpc(name:string, args:Args) { calls.push([name,args]); return ok; }};
  return {calls, backend, context, facade:bind(context,backend)};
}
function envelope(op:string, payload:Args) {
  return ["d1_automatic_issuance", {p_actor:"service",p_pool:"pool",p_namespace:"ns",p_request_id:"rq",p_operation:op,p_payload:payload}];
}
Deno.test("S2: all 064 operations keep their bound request even on namespace calls", async () => {
  const {calls,facade,context} = fixture();
  Object.assign(context, {actor:"other",pool:"other",namespace:"other",request_id:"other"});
  for (const [op,key,payload] of inventory) {
    const rq = key === "p_request_id";
    const id = {p_authorized_by:"service",[key]:rq ? "rq":"ns"};
    const args = {...payload,...id};
    for (const [extra,error] of [[{p_pool:"pool"},invalid],[{[rq?"p_namespace":"p_request_id"]:rq?"ns":"rq"},invalid],
      [{[key]:rq?"ns":"rq"},denied],[{p_authorized_by:"other"},denied]] as const) {
      eq(await facade.rpc(op,{...args,...extra}),error,op);
    }
    for(const k of Object.keys(payload)) eq(await facade.rpc(op,{...args,[k]:undefined}),invalid,k);
    eq(calls,[]); same(await facade.rpc(op,args),ok); eq(calls.splice(0),[envelope(op,payload)]);
    if ("p_limit" in payload) {
      for(const partial of [{},{p_limit:0},{p_after:""}]) {
        same(await facade.rpc(op,{...id,...partial}),ok); eq(calls.splice(0),[envelope(op,partial)]);
      }
      for(const k of ["p_limit","p_after"]) eq(await facade.rpc(op,{...id,[k]:null}),invalid);
      eq(calls,[]);
    }
  }
});
Deno.test("S2: snapshot shared JSON subtrees before return; no hooks on rejection", async () => {
  const {calls,facade} = fixture(); const op="d1_record_transaction_page";
  const send=(p_page:unknown)=>facade.rpc(op,{p_authorized_by:"service",p_namespace:"ns",p_page});
  let invoked=0; const hook=()=>++invoked;
  const loop:Args={}; loop.child=loop;
  for(const input of [Object.create({id:1}),Object.defineProperty({},"item",{get:hook,enumerable:true}),
    {toJSON:hook}, {child:[{[Symbol()]:1}]}, new Array(1), [Infinity], [1n],loop, new Date(0)]) eq(await send(input),invalid);
  for(const op of ["toString","constructor","__proto__","d1_automatic_issuance","release_request_valid_key","public.d1_load_unsigned_transaction"]) {
    eq(await facade.rpc(op,{}),failure("22023","invalid_automatic_issuance_operation"));
  }
  eq(invoked,0); eq(calls,[]);
  const shared={request_id:"other", ids:[3]}; const page=[shared,shared]; const pending=send(page);
  shared.ids.push(4); page.length=0; same(await pending,ok);
  const original={request_id:"other",ids:[3]}; eq(calls,[envelope(op,{p_page:[original,original]})]);
});
Deno.test("S2/S5: uncertain calls retain identity and are never replayed; manual client remains direct", async () => {
  const {backend,facade,calls}=fixture();
  for(const [client,expected] of [[backend,["d1_reserve_issuance_sequence",{p_request_id:"rq",p_authorized_by:"service",p_observed_account_sequence:"9"}]],
    [facade,envelope("d1_reserve_issuance_sequence",{p_observed_account_sequence:"9"})]] as const) {
    same(await new CustodyDatabase(client).reserveIssuanceSequence("rq","service","9"),ok.data); eq(calls.splice(0),[expected]);
  }
  const backendError=failure("40001","conflict"); const uncertain=new Error("unknown acknowledgement");
  const op="d1_load_submission_attempt"; const id={p_authorized_by:"service",p_request_id:"rq"};
  const routed=bind(ctx,{rpc(name,args){calls.push([name,args]); if(calls.length===1)return Promise.resolve(backendError); throw uncertain;}});
  same(await routed.rpc(op,id),backendError);
  await rejects(async()=>await routed.rpc(op,id),(e)=>e===uncertain); eq(calls,[envelope(op,{}),envelope(op,{})]);
});
