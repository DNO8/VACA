import { strict as A } from "node:assert";
import { createHash } from "node:crypto";
import { fixture, request_id } from "../fixtures/automatic-issuance-processor.ts";
import { createAutomaticIssuanceProcessor as create } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import { submitAutomaticIssuance } from "../../functions/d1-custody/automatic-issuance-submission.ts";
type H = ReturnType<typeof fixture>;
const sha = (v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const mark = (h:H)=>sha([h.mutations,h.attempt()]);
const phase = (v:unknown,p:string)=>{A.deepEqual(v,{request_id,phase:p});A.ok(Object.isFrozen(v));};
const err = (code:string,status:number)=>({message:code,code,status});
function wire(h:H, edit:(op:string,r:any,p:any)=>void){const original=h.dependencies.client.rpc; h.dependencies.client.rpc=async(n,p)=>{const r=await original(n,p);edit(String(p.p_operation??n),r.data,p);return r;};}
Deno.test("S2/S4 unmatched incident, expired admission and conflicting replay stop at exact boundary",async()=>{
 for(const [db,code,status] of [["22023","deadline_expired",410],["23505","automatic_payment_conflict",409]] as const){
 const h=fixture(), calls:string[]=[]; const before=mark(h);h.dependencies.client.rpc=async(n,p)=>{calls.push(n);A.equal(p.p_actor,h.dependencies.actor);return {data:null,error:{code:db,message:code}};};const run=create(h.dependencies);
 await A.rejects(run({...h.hint,incident_id:"other"}),err("payment_mismatch",422));A.deepEqual(calls,[]);A.equal(mark(h),before);
 await A.rejects(run(h.hint),err(code,status)); A.deepEqual(calls,["d1_prepare_automatic"]); A.deepEqual(h.events,[...h.paymentPaths,...h.paymentPaths]);A.equal(mark(h),before);
 }});
Deno.test("S4 changed allocation, request origin or confirmation cutoff never opens dispatcher",async()=>{
 for (const f of [ (r:any)=>r.allocation.allocated_amount="9.9000000",(r:any)=>r.request_id="88888888-8888-4888-8888-888888888888",(r:any)=>r.allocation.reservation.request.deadline="1970-01-01T00:17:12Z",(r:any,h:H)=>r.allocation.reservation.authorized_by=h.dependencies.teamFunders[0] ]){
 const h=fixture();wire(h,(op,r)=>{if(op==="d1_prepare_automatic")f(r,h);});const run=create(h.dependencies);
 for(let i=0;i<2;i++){const before=mark(h);await A.rejects(run(h.hint),err("automatic_preparation_unknown",503));if(i)A.equal(mark(h),before);}A.deepEqual(h.calls.map(c=>c[0]),Array(2).fill("d1_prepare_automatic"));A.deepEqual(h.mutations,["admission"]);
 }});
Deno.test("S2/S5 late revocation after signed persistence, then captured ports and fresh claim",async()=>{
 const h=fixture(),run=create(h.dependencies);const never=()=>{throw Error("port rebound");};h.dependencies.source.readAccountAtCheckpoint=never;h.dependencies.client.rpc=never;
 phase(await run(h.hint),"history_pending");h.modes.deny="d1_claim_submission_attempt";
 await A.rejects(run(h.hint),err("unauthorized_issuance_service_scope",403));A.equal(h.events.at(-1),h.modes.deny);A.ok(h.mutations.includes("d1_record_signed_transaction"));A.equal(h.attempt(),null);A.ok(!h.events.includes("POST"));
 h.modes.deny="";phase(await run(h.hint),"submission_acknowledged");A.equal(h.events.filter(x=>x==="POST").length,1);
 });
Deno.test("S1/S2/S4 ambiguous claim acknowledgement, historical principals and distinct snapshot",async()=>{
 const h=fixture();let alternate=false,lose=true;const hash="8".repeat(64),other=h.dependencies.teamFunders[0];wire(h,(op,r,p)=>{
 if(op==="d1_claim_submission_attempt" && lose){lose=false;throw Error("lost claim reply");}
 if(!alternate)return;if(op==="d1_load_submission_attempt" && r.attempt){r.attempt.authorized_by=other;r.attempt.snapshot_hash=hash;}
 if(op==="d1_load_initial_financial_observation" && p.p_payload.p_snapshot_hash===hash){r.observation.snapshot_hash=hash;r.observation.authorized_by=other;}
 });const run=create(h.dependencies);phase(await run(h.hint),"history_pending");phase(await run(h.hint),"submission_unknown");A.ok(h.attempt());A.ok(!h.events.includes("POST"));alternate=true;
 const before=mark(h);for(let i=0;i<2;i++)phase(await run(h.hint),"attempt_pending");A.equal(mark(h),before);A.equal(h.events.filter(x=>x==="key").length,1);A.equal(h.events.filter(x=>x==="d1_claim_submission_attempt").length,1);A.ok(!h.events.includes("POST"));
 });
Deno.test("S1/S4/S6 replay requires fresh exact CB economics and independently validated inclusion",async()=>{
 for(const incl of ["failed","success"] as const){const h=fixture();let mode="missing";const fetcher=h.dependencies.fetcher;h.dependencies.fetcher=async(i,init)=>{const r=await fetcher(i,init);if(String(i).includes("/claimable_balances/") && mode==="wrong"){const j=await r.json();j.amount="9.9999999";return Response.json(j);}return r;};h.dependencies.now=()=>mode==="stale"?800:733;
 wire(h,(op,r)=>{if(op==="d1_load_issuance_outcome"&&r.outcome){r.outcome.authorized_by=h.dependencies.teamFunders[0];if(mode==="corrupt")r.outcome.transaction_hash="7".repeat(64);}});
 const run=create(h.dependencies);phase(await run(h.hint),"history_pending");h.modes.ambiguous=true;phase(await run(h.hint),"submission_unknown");h.modes.include=incl;phase(await run(h.hint),"history_pending");phase(await run(h.hint),incl==="failed"?"issuance_failed":"included_unobserved");const before=mark(h);h.modes.present=true;
 for(mode of ["wrong","stale","valid"]){phase(await run(h.hint),incl==="failed"?"issuance_failed":mode==="valid"?"cb_observed":"included_unobserved");A.equal(mark(h),before);}mode="corrupt";await A.rejects(run(h.hint),err("initial_issuance_journal_unavailable",503));A.equal(mark(h),before);A.equal(h.events.filter(x=>x==="POST").length,1);}
 });

const persist = "d1_record_automatic_financial_observation";
const freshPersist = "d1_record_fresh_automatic_financial_observation";
const attemptRead = "d1_load_submission_attempt";
const sensitive = (h: H) => h.events.filter(event => event === "key" || event === "POST" ||
  event === "d1_record_signed_transaction" || event === "d1_record_automatic_signed_transaction" ||
  event === "d1_claim_submission_attempt" || event === "d1_claim_automatic_submission_attempt");
const prerequisiteWrites = ["d1_record_transaction_page", "d1_record_operating_credit", "d1_register_issuance_intent",
  "d1_reserve_issuance_sequence", "d1_save_unsigned_transaction", "d1_record_issuance_fee_commitment"];

for (const fault of ["transaction mismatch", "accessor", "scope denied"] as const) {
  Deno.test(`U1 rejects a 072 acknowledgement with ${fault} without opening key authority`, async () => {
    const h = fixture(true);
    let replies = 0, getters = 0;
    if (fault === "scope denied") {
      const rpc = h.dependencies.client.rpc;
      h.dependencies.client.rpc = (name, args) => {
        if (name === persist || name === freshPersist) h.modes.deny = name;
        return rpc(name, args);
      };
    }
    wire(h, (op, r) => {
      if (op !== persist && op !== freshPersist) return;
      replies++;
      if (fault === "scope denied") { A.equal(r, null); return; }
      if (fault === "transaction mismatch") {
        r.transaction_hash = "0".repeat(64);
      } else {
        Object.defineProperty(r, "snapshot_hash", { enumerable: true, get() { getters++; return "0".repeat(64); } });
      }
    });
    const run = create(h.dependencies);
    A.deepEqual(await run(h.hint), { request_id: h.request_id, phase: "discovery_pending" });
    A.deepEqual(await run(h.hint), { request_id: h.request_id, phase: "history_pending" });
    h.events.length = 0; h.mutations.length = 0;
    const result = await h.withCreationFetch(() => run(h.hint).catch((cause: unknown) => cause));
    A.deepEqual(sensitive(h), [], `${fault}: key, signed journal, claim and POST must all remain zero`);
    A.deepEqual([replies, getters, h.attempt()], [1, 0, null]);
    // An untrustworthy response cannot undo an otherwise valid committed write.
    A.deepEqual(h.mutations, fault === "scope denied" ? prerequisiteWrites : [...prerequisiteWrites, persist]);
    const status = fault === "scope denied" ? 403 : 503;
    const code = fault === "scope denied" ? "unauthorized_issuance_service_scope" : "automatic_financial_assembly_unavailable";
    A.ok(result instanceof Error);
    A.deepEqual({ name: result.name, message: result.message, code: Reflect.get(result, "code"), status: Reflect.get(result, "status") },
      { name: "Error", ...err(code, status) });
  });
}

Deno.test("U1 preserves the fail-closed pending-attempt guard before coverage or authority", async () => {
  const h = fixture(true);
  // Corrupt the read only, never create an attempt or substitute a legacy receipt.
  wire(h, (op, r) => { if (op === attemptRead) r.attempt = {}; });
  const run = create(h.dependencies);
  await A.rejects(run(h.hint), { name: "Error", ...err("initial_submission_unavailable", 503) });
  A.deepEqual(h.events, [...h.paymentPaths, "admission", "d1_load_issuance_outcome", attemptRead, attemptRead]);
  A.deepEqual([h.mutations, h.attempt(), sensitive(h)], [["admission"], null, []]);
});

Deno.test("U1 rejects notification-supplied receipt and hash without consulting authority", async () => {
  const h = fixture(true), run = create(h.dependencies);
  const snapshot_hash = "1".repeat(64), forged = { ...h.hint, snapshot_hash, observation: {
    kind: "d1_automatic_financial_observation", revision: 1, snapshot_hash,
  } };
  await A.rejects(run(forged), { name: "Error", ...err("invalid_request", 400) });
  A.deepEqual([h.calls, h.events, h.mutations, h.attempt()], [[], [], [], null]);
});

Deno.test("U1 preserves pre-signed envelope validation before even reading assembly", async () => {
  const h = fixture(true);
  let assemblyReads = 0;
  await A.rejects(submitAutomaticIssuance(h.dependencies.client, {
    actor: h.dependencies.actor, pool: h.dependencies.pool, namespace: h.dependencies.namespace, requestId: h.request_id,
  }, { signedXdr: "not XDR", attemptId: h.request_id, get assembly(): never {
    assemblyReads++; throw Error("assembly must not be read before pre-signed validation");
  } }), { name: "Error", ...err("automatic_submission_unavailable", 503) });
  A.deepEqual([assemblyReads, h.calls, h.events, h.mutations, h.attempt()], [0, [], [], [], null]);
});
