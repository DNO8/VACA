import assert from "node:assert/strict";
import {Buffer} from "node:buffer";
import {Networks, StrKey, hash} from "@stellar/stellar-sdk";
import {createAutomaticIssuanceRetirementProof as create, type AutomaticIssuanceRetirementDependencies as Ports} from "../../functions/d1-custody/automatic-issuance-retirement-proof.ts";
import type {InitialIssuanceOutcome} from "../../functions/d1-custody/initial-issuance-outcome.ts";
const addr=(n:number)=>StrKey.encodeEd25519PublicKey(Buffer.alloc(32,n));
const uuid=(n:number)=>`eeeeeeee-bbbb-4444-8888-${String(n).padStart(12,"0")}`;
const h=(n:number)=>n.toString(16).repeat(64);
const seq="9007199254740993", pool=addr(17), namespace=uuid(1), request_id=uuid(2), attempt_id=uuid(3);
const scope={namespace,request_id,pool,actor:addr(18)};
const base={namespace,request_id,pool,revision:1,network:"TESTNET"};
const common={...base,transaction_hash:h(3),envelope_hash:hash(Buffer.from("AQID","base64")).toString("hex")};
function make(){
 const pay={pool,donor:addr(21),asset:{type:"native"},amount:"1.0000000",operation_id:"1",transaction_hash:h(9)};
 const input={request_id,authorized_by:addr(19),payment:pay,request:{version:1,incident_id:uuid(4),donor:pay.donor,beneficiary:addr(22),asset:pay.asset,amount:pay.amount,deadline:"1970-01-01T00:05:00Z"},memo_hash:h(8),confirmed_at:0,ledger:19};
 const intent={...base,kind:"d1_issuance_request_intent",preparation_input:input,preparation:{revision:1,state:"allocated",request_id,allocation:{}}};
 const reservation={...base,kind:"d1_issuance_sequence_reservation",intent,observed_account_sequence:"9007199254740992",transaction_sequence:seq};
 const signed={...common,kind:"d1_signed_transaction_journal",reservation,authorized_by:addr(30),snapshot_hash:h(6),signed_xdr:"AQID"};
 const attempt={...common,kind:"d1_submission_attempt",reservation:structuredClone(reservation),authorized_by:addr(31),snapshot_hash:h(7),attempt_id,claimed_at:1890};
 const anchor={sequence:99,closedAt:2010,hash:h(4)};
 const raw={transaction:{result_xdr:"AAAA",envelope_xdr:"AQID"},ledger:{sequence:33}};
 const observation={network:"TESTNET" as const,source:pool,feePayer:pool,sequence:seq,transactionHash:h(3),envelopeXdr:"AQID",resultXdr:"AAAA",ledger:33,closedAt:1920,ledgerHash:h(2),context:{firstLedger:12,pool,anchor},raw,outcome:"success" as const,operationTypes:[14],poolOperationSourceIndices:[0],pagingToken:"141733924864",feeChargedStroops:"100",feeBidStroops:"100"};
 let decoded:InitialIssuanceOutcome={kind:"d1_initial_issuance_outcome",revision:1,observation,outcome:"success",claimableBalanceId:"00000000"+h(3)};
 const outcome={...common,kind:"d1_issuance_outcome_journal",attempt_id,authorized_by:addr(32),outcome_hash:h(5),observed_outcome:structuredClone(decoded) as InitialIssuanceOutcome};
 const rows={signed,attempt,outcome} as {signed:typeof signed|null;attempt:typeof attempt|null;outcome:typeof outcome|null};
 const checkpoint={cursor:"0",through_ledger:39,closed_at:1955,ledger_hash:h(1)};
 const state={kind:"d1_discovery_state",revision:1,network:"TESTNET",pool,namespace,first_ledger:12,checkpoint,coverage_complete:true};
 const head={sequence:39,closedAt:1955,hash:h(1)};
 const account={anchor:{...head},pool,networkPassphrase:Networks.TESTNET as typeof Networks.TESTNET,sequence:seq,lastModifiedLedger:39,baseFee:"100",baseReserve:"5000000",native:{balance:"100000000",sellingLiabilities:"0"},issuedBalances:[],account:{subentry_count:0,num_sponsoring:0,num_sponsored:0}};
 const control={time:1953,after:()=>{},calls:[] as string[]};
 const deps={loadJournals:async(s)=>{control.calls.push("J");assert.deepEqual(s,scope);assert(Object.isFrozen(s));return rows},verifyOutcome:(p,x,i)=>{control.calls.push("V");assert.deepEqual([p,x,i],[pool,"AQID",{context:observation.context,...raw}]);return decoded},loadDiscoveryState:async(s)=>{control.calls.push("D");assert.deepEqual(s,scope);return state},source:{readAccountAtCheckpoint:async(c)=>{control.calls.push("R");assert.deepEqual(c,{pool,firstLedger:12,checkpoint});assert(Object.isFrozen(c.checkpoint));control.after();return account}},now:()=>{control.calls.push("T");return control.time}} satisfies Ports;
 return {deps,control,state,account,rows,signed,attempt,outcome,reservation,fail(){decoded={...decoded,outcome:"failed",claimableBalanceId:null,observation:{...observation,outcome:"failed"}};outcome.observed_outcome=structuredClone(decoded)},expected:{namespace,pool,networkPassphrase:Networks.TESTNET,anchor:head,sequence:seq,lastModifiedLedger:39}};
}
type F=ReturnType<typeof make>;
const unavailable="proof_unavailable";
async function denied(run:()=>Promise<unknown>,state=unavailable){const code="automatic_issuance_retirement_"+state;await assert.rejects(run,{code,message:code,status:state===unavailable?503:409})}
Deno.test("S1/S2/S5 bound immutable projection from later-than-inclusion, not later-than-page",async()=>{const f=make(),s={...scope},deps={...f.deps},op=create(s,deps);s.request_id=uuid(8);deps.loadJournals=async()=>{throw Error()};const result=await Reflect.apply(op,null,[{sequence:"0",pool:addr(9)}]);assert.deepEqual(result,f.expected);assert(Object.isFrozen(result)&&Object.isFrozen(result.anchor));assert.equal(f.control.calls.join(""),"JVDRT")});
const cases:[string,(f:F)=>void,string,string?][]=[
 ["missing attempt",f=>{f.rows.attempt=null;f.rows.outcome=null},"J","pending"], ["unknown",f=>{f.rows.outcome=null},"J","unknown"], ["verified failure",f=>f.fail(),"JV","failed"],
 ["foreign request",f=>{f.signed.request_id=uuid(7)},"J"],["alternate attempt",f=>{f.outcome.attempt_id=uuid(9)},"J"],["reservation body differs",f=>{f.attempt.reservation.intent.preparation_input.authorized_by=addr(44)},"J"],["different envelope bytes",f=>{f.signed.signed_xdr="AAAA"},"J"],["different CB ID",f=>{Reflect.set(f.outcome.observed_outcome,"claimableBalanceId","00000000"+h(8))},"JV"],
 ["checkpoint head",f=>{f.account.anchor.sequence++},"JVDR"],["older modified ledger",f=>{f.account.lastModifiedLedger=32},"JVDR"],["rounded-down sequence",f=>{f.account.sequence="9007199254740992"},"JVDR"],["30 seconds during read",f=>{f.control.after=()=>{f.control.time=1985}},"JVDRT"],["over two seconds future",f=>{f.control.time=1952},"JVDRT"],["one read only",f=>{f.control.after=()=>{throw Error("changed head")}},"JVDR"]];
for(const [tag,change,calls,code] of cases) Deno.test("S1/S2/S5 "+tag,async()=>{const f=make();change(f);await denied(create(scope,f.deps),code);assert.equal(f.control.calls.join(""),calls)});
Deno.test("S1 opaque stored SQL bytes never reach account reader with default SDK",async()=>{const f=make();const {verifyOutcome:_,...others}=f.deps;await denied(create(scope,others));assert.deepEqual(f.control.calls,["J"])});
Deno.test("S5 stored receipt accessor not invoked",async()=>{const f=make();let n=0;Object.defineProperty(f.outcome,"attempt_id",{get(){n++;return attempt_id}});await denied(create(scope,f.deps));assert.equal(n,0)});
Deno.test("S5 read account projection without invoking accessor",async()=>{const f=make();let n=0;Object.defineProperty(f.account,"sequence",{get(){n++;return seq}});try{await denied(create(scope,f.deps))}finally{assert.equal(n,0)}});
Deno.test("S2/S5 nested preparation bound even when both reservations agree",async()=>{const f=make();for(const r of [f.reservation,f.attempt.reservation])r.intent.preparation_input.request_id=uuid(9);await denied(create(scope,f.deps));assert.deepEqual(f.control.calls,["J"])});
