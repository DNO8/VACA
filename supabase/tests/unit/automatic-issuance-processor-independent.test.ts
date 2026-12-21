import { strict as A } from "node:assert";
import { createHash } from "node:crypto";
import { automaticFixture, seedLegacyAttempt } from "../fixtures/automatic-issuance-journals.ts";
import { fixture, request_id } from "../fixtures/automatic-issuance-processor.ts";
import { createAutomaticIssuanceProcessor as create } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import { submitAutomaticIssuance } from "../../functions/d1-custody/automatic-issuance-submission.ts";
type H = ReturnType<typeof fixture>;
const sha = (v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const mark = (h:H)=>sha([h.mutations,h.attempt()]);
const phase = (v:unknown,p:string,id=request_id)=>{A.deepEqual(v,{request_id:id,phase:p});A.ok(Object.isFrozen(v));};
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
const automaticClaim = "d1_claim_automatic_submission_attempt";
const automaticSign = "d1_record_automatic_signed_transaction";
type Automatic = ReturnType<typeof automaticFixture>;

async function capturedTurn(h: Automatic) {
  const run = create(h.dependencies);
  const never = (): never => { throw Error("port rebound"); };
  h.dependencies.source.readAccountAtCheckpoint = never;
  h.dependencies.client.rpc = never;
  const turn = async (expected: string) => phase(await run(h.hint), expected, h.request_id);
  await turn("discovery_pending");
  await turn("history_pending");
  return { turn, submit: () => h.withCreationFetch(() => run(h.hint)) };
}

Deno.test("S2/S5 late revocation leaves an orphan; a clean journal permits one claim and POST", async () => {
  const h = automaticFixture();
  const { submit, turn } = await capturedTurn(h);
  h.modes.deny = automaticClaim;
  await A.rejects(submit(), err("unauthorized_issuance_service_scope", 403));
  A.equal(h.events.at(-1), automaticClaim);
  A.equal(h.mutations.at(-1), automaticSign);
  A.equal(h.winner(), null);
  const before = mark(h);
  h.modes.deny = "";
  await turn("submission_unknown");
  A.equal(mark(h), before);
  A.equal(h.winner(), null);
  A.deepEqual(sensitive(h), ["key", automaticSign, automaticClaim]);

  const fresh = automaticFixture();
  const next = await capturedTurn(fresh);
  phase(await next.submit(), "submission_acknowledged", fresh.request_id);
  A.ok(fresh.winner());
  A.deepEqual(sensitive(fresh), ["key", automaticSign, automaticClaim, "POST"]);
});

Deno.test("S1/S2/S4 ambiguous claim acknowledgement, historical principals and distinct snapshot", async () => {
  const h = automaticFixture("lost to other actor");
  const { submit, turn } = await capturedTurn(h);
  phase(await submit(), "submission_unknown", h.request_id);
  const owner = h.winner();
  A.ok(owner);
  A.equal(owner.authorized_by, h.dependencies.teamFunders[0]);
  A.notEqual(owner.authorized_by, h.dependencies.actor);
  const signedHash = h.calls.find(([name]) => name === automaticSign)?.[1].p_snapshot_hash;
  A.ok(signedHash);
  A.notEqual(signedHash, owner.snapshot_hash);
  const before = mark(h);
  for (let i = 0; i < 2; i++) {
    const start = h.calls.length;
    await turn("attempt_pending");
    A.deepEqual(h.calls.slice(start).filter(([n]) => n === "d1_load_automatic_financial_observation")
      .map(([, args]) => args.p_snapshot_hash), [signedHash, owner.snapshot_hash]);
    A.deepEqual(h.winner(), owner);
    A.equal(mark(h), before);
  }
  A.deepEqual(sensitive(h), ["key", automaticSign, automaticClaim]);
});

Deno.test("S1/S4/S6 replay requires fresh exact CB economics and independently validated inclusion", async () => {
  const pending = automaticFixture("", () => { throw Error("synthetic connection lost"); });
  const { submit, turn } = await capturedTurn(pending);
  phase(await submit(), "submission_unknown", pending.request_id);
  const owner = pending.winner();
  A.ok(owner);
  const saved = mark(pending);
  await turn("attempt_pending");
  A.deepEqual(pending.winner(), owner);
  A.equal(mark(pending), saved);
  A.deepEqual(sensitive(pending), ["key", automaticSign, automaticClaim, "POST"]);

  // Only a shared journal owner can authorize recording inclusion. Seed it without dispatching.
  for (const incl of ["failed", "success"] as const) {
    const h = fixture();
    await seedLegacyAttempt(h);
    const attempt = h.attempt();
    A.ok(attempt);
    h.events.length = 0;
    let mode = "missing";
    const fetcher = h.dependencies.fetcher;
    h.dependencies.fetcher = async (i, init) => {
      const response = await fetcher(i, init);
      if (String(i).includes("/claimable_balances/") && mode === "wrong") {
        return Response.json({ ...await response.json(), amount: "9.9999999" });
      }
      return response;
    };
    h.dependencies.now = () => mode === "stale" ? 800 : 733;
    wire(h, (op, r) => {
      if (op === "d1_load_issuance_outcome" && r.outcome) {
        r.outcome.authorized_by = h.dependencies.teamFunders[0];
        if (mode === "corrupt") r.outcome.transaction_hash = "7".repeat(64);
      }
    });
    const run = create(h.dependencies);
    h.modes.include = incl;
    phase(await run(h.hint), "history_pending");
    phase(await run(h.hint), incl === "failed" ? "issuance_failed" : "included_unobserved");
    const before = mark(h);
    h.modes.present = true;
    for (mode of ["wrong", "stale", "valid"]) {
      phase(await run(h.hint), incl === "failed" ? "issuance_failed" : mode === "valid" ? "cb_observed" : "included_unobserved");
      A.equal(mark(h), before);
    }
    mode = "corrupt";
    await A.rejects(run(h.hint), err("initial_issuance_journal_unavailable", 503));
    A.equal(mark(h), before);
    A.deepEqual(h.attempt(), attempt);
    A.equal(h.mutations.filter(n => n === "d1_record_issuance_outcome").length, 1);
    A.deepEqual(sensitive(h), []);
  }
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
