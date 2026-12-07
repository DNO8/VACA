import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { hash, Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { createAutomaticIssuanceProcessor } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import { createAutomaticIssuanceRpc } from "../../functions/d1-custody/automatic-issuance-rpc.ts";
import { createAutomaticPreparation } from "../../functions/d1-custody/automatic-preparation.ts";
import { TestnetPayments } from "../../functions/d1-custody/adapters.ts";
import { createIssuanceCoordinator } from "../../functions/d1-custody/issuance-coordinator.ts";
import { fixture, request_id, type AutomaticFixtureTransport } from "../fixtures/automatic-issuance-processor.ts";

type H = ReturnType<typeof fixture>;
type Row = Record<string, unknown>;
const outcome = "d1_load_issuance_outcome", attempt = "d1_load_submission_attempt";
const automaticAttempt = "d1_load_automatic_submission_attempt", automaticSigned = "d1_load_automatic_signed_transaction";
const automaticObservation = "d1_load_automatic_financial_observation", freshObservation = "d1_record_fresh_automatic_financial_observation";
const automaticClaim = "d1_claim_automatic_submission_attempt", automaticSign = "d1_record_automatic_signed_transaction";
const discovery = "d1_record_discovery_page", history = "d1_record_transaction_page";
const claim = "d1_claim_submission_attempt", record = "d1_record_issuance_outcome";
const sign = "d1_record_signed_transaction", coverage = ["d1_load_discovery_state", "income", discovery,
  "d1_load_transaction_history_state", "history", history];
const prefix = (h: H) => [...h.paymentPaths, "admission", outcome, attempt];
const earlyHistory = [automaticAttempt, automaticSigned];
const count = (h: H, event: string) => h.events.filter(e => e === event).length;
const clear = (h: H) => { h.events.length = 0; h.mutations.length = 0; h.calls.length = 0; };
function phase(result: unknown, expected: string, id = request_id) {
  equal(result, { request_id: id, phase: expected }); equal(Object.isFrozen(result), true);
}
function error(promise: Promise<unknown>, code: string, status: number) {
  return rejects(promise, { name: "Error", message: code, code, status });
}

function automaticFixture(fault = "", reply: AutomaticFixtureTransport["reply"] = (_request, saved) =>
  Response.json({ hash: saved.transaction_hash, successful: true })) {
  let signed: Row | null = null, winner: Row | null = null, observation: Row | null = null, losingWinner: Row | null = null;
  const h = fixture(true, { signed: () => structuredClone(signed), reply });
  const { namespace, pool, actor, client } = h.dependencies;
  const rpc = client.rpc, identity = { namespace, pool, network: "TESTNET", request_id: h.request_id, revision: 1 };
  const now = h.dependencies.now();
  let clock = now;
  const response = (data: unknown) => ({ data: structuredClone(data), error: null });
  const lookup = (kind: string, row: Row) => response({ ...identity, kind: `d1_automatic_${kind}_lookup`, ...row });
  h.dependencies.now = () => clock;
  h.dependencies.loadPoolSigner = (address: string) => {
    h.events.push("key"); equal(address, pool);
    return Keypair.fromRawEd25519Seed(Buffer.alloc(32, 221)); // Same public synthetic seed as the captured fixture.
  };
  client.rpc = async (name, args) => {
    if (name === freshObservation) {
      const result = await rpc(name, args);
      observation = structuredClone(result.data.observation);
      return result;
    }
    if (name === automaticAttempt || name === automaticSigned || name === automaticObservation || name === automaticClaim || name === automaticSign) {
      h.events.push(name); h.calls.push([name, structuredClone(args)]);
      equal([args.p_request_id, args.p_actor], [h.request_id, actor]);
      if (name === automaticAttempt) return lookup("submission_attempt", { attempt: winner });
      if (name === automaticSigned) return lookup("signed_transaction", { transaction: signed });
      ok(observation);
      if (name === automaticObservation) {
        equal(args.p_snapshot_hash, observation.snapshot_hash);
        return lookup("financial_observation", { transaction_hash: observation.transaction_hash,
          snapshot_hash: observation.snapshot_hash, observation });
      }
      equal(args.p_snapshot_hash, observation.snapshot_hash);
      if (name === automaticSign) {
        const xdr = String(args.p_signed_xdr), tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
        ok(tx instanceof Transaction); equal(tx.signatures.length, 1);
        ok(Keypair.fromPublicKey(pool).verify(tx.hash(), tx.signatures[0].signature()));
        equal(tx.hash().toString("hex"), observation.transaction_hash);
        const snapshot = observation.snapshot as { unsigned: { reservation: Row } };
        equal(signed, null); h.mutations.push(name);
        signed = { ...identity, kind: "d1_automatic_signed_transaction_journal", authorized_by: actor, signed_xdr: xdr,
          envelope_hash: hash(Buffer.from(xdr, "base64")).toString("hex"), transaction_hash: observation.transaction_hash,
          snapshot_hash: observation.snapshot_hash, reservation: snapshot.unsigned.reservation };
        return response(signed);
      }
      if (fault === "denied") return { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };
      ok(signed); equal(winner, null); h.mutations.push(name);
      winner = { ...identity, kind: "d1_automatic_submission_attempt", authorized_by: actor, claimed_at: clock,
        attempt_id: args.p_attempt_id, snapshot_hash: signed.snapshot_hash, envelope_hash: signed.envelope_hash,
        transaction_hash: signed.transaction_hash, reservation: signed.reservation };
      if (fault === "lost") throw Error("claim committed before connection closed");
      if (fault === "malformed") return response({ kind: "d1_automatic_submission_claim", revision: 1, claimed: true });
      const mismatched = { ...winner, attempt_id: request_id };
      if (fault === "historical") winner = losingWinner = mismatched;
      return response({ kind: "d1_automatic_submission_claim", revision: 1, claimed: !losingWinner,
        attempt: fault === "wrong nonce" ? mismatched : winner });
    }
    return await rpc(name, args);
  };
  return { ...h, expire() { clock = now + 31; }, winner: () => structuredClone(winner) };
}

async function seedLegacyAttempt(h: H) {
  const { namespace, pool, actor, now, loadPoolSigner, client, fetcher } = h.dependencies;
  await createAutomaticPreparation({ namespace, pool, actor }, { client, payments: new TestnetPayments(fetcher) })(h.hint);
  const dispatcher = createAutomaticIssuanceRpc({ namespace, actor, pool, request_id: h.request_id }, client);
  const args = { p_request_id: h.request_id, p_authorized_by: actor };
  const rpc = async (name: string, params: Row = {}) => {
    const result = await dispatcher.rpc(name, { ...args, ...params }); equal(result.error, null); return result.data;
  };
  const { unsignedXdr, reservation } = await createIssuanceCoordinator({ pool, now, fee: () => "100",
    observeAccount: async () => ({ network: "TESTNET", pool, sequence: "2" }), database: {
      loadUnsignedTransaction: () => rpc("d1_load_unsigned_transaction"), registerIssuanceIntent: () => rpc("d1_register_issuance_intent"),
      reserveIssuanceSequence: (_id, _admin, sequence) => rpc("d1_reserve_issuance_sequence", { p_observed_account_sequence: sequence }),
      saveUnsignedTransaction: (_id, _admin, xdr, digest) => rpc("d1_save_unsigned_transaction", { p_unsigned_xdr: xdr, p_transaction_hash: digest }),
    } })(h.request_id, actor);
  const tx = TransactionBuilder.fromXDR(unsignedXdr, Networks.TESTNET); ok(tx instanceof Transaction);
  tx.sign(await loadPoolSigner(pool));
  const financial = await rpc("d1_record_fresh_initial_financial_observation", { p_snapshot: {
    kind: "d1_initial_financial_snapshot", revision: 1, namespace, pool, network: "TESTNET", requestId: h.request_id,
    commitment: { reservation }, expiresAt: now() + 30,
  } });
  const p_snapshot_hash = (financial as Row).snapshot_hash;
  await rpc(sign, { p_snapshot_hash, p_signed_xdr: tx.toXDR() });
  await rpc(claim, { p_snapshot_hash, p_attempt_id: crypto.randomUUID() });
}

Deno.test("automatic processor rejects caller bindings without reads or mutations", async () => {
  const h = fixture(), run = createAutomaticIssuanceProcessor(h.dependencies);
  let getterCalls = 0;
  const accessor = { ...h.hint, get incident_id() { getterCalls++; return h.hint.incident_id; } };
  for (const hint of [null, [], accessor, { ...h.hint, request_id }, { ...h.hint, actor: h.dependencies.actor }]) {
    await error(run(hint), "invalid_request", 400);
    equal([h.calls, h.events, h.mutations, getterCalls], [[], [], [], 0]);
  }
});

Deno.test("processor captures bindings, commits one automatic winner and acknowledges one POST", async () => {
  const h = automaticFixture(), run = createAutomaticIssuanceProcessor(h.dependencies);
  const rebound = () => { throw Error("rebound dependency"); };
  Object.assign(h.dependencies, { namespace: request_id, actor: h.dependencies.pool, pool: "other", firstLedger: 999,
    operatingCreditOperationId: "1", fetcher: rebound, loadPoolSigner: rebound, now: rebound });
  h.dependencies.teamFunders[0] = "other";
  h.dependencies.client.rpc = rebound;
  h.dependencies.source.readPage = rebound;
  await reachCapturedFinancialGate(h, run);
  const result = await h.withCreationFetch(() => run(h.hint));
  equal({ result, effects: sensitiveEffects(h) }, {
    result: { request_id: h.request_id, phase: "submission_acknowledged" }, effects: [1, 1, 1, 1],
  });
  equal(Object.isFrozen(result), true);
  equal(h.events.slice(-7), [...earlyHistory, freshObservation, "key", automaticSign, automaticClaim, "POST"]);
  equal(h.mutations, [...pendingWrites, persist, automaticSign, automaticClaim]);
  equal(count(h, record), 0); ok(h.winner());
});

for (const fault of ["malformed", "HTTP 403"] as const) {
  Deno.test(`automatic POST ${fault} is unknown and historical replay never resends`, async () => {
    let replies = 0;
    const h = automaticFixture("", () => {
      replies++;
      return fault === "malformed"
        ? new Response("{", { headers: { "content-type": "application/json" } })
        : new Response(null, { status: 403 });
    });
    const run = createAutomaticIssuanceProcessor(h.dependencies);
    await reachCapturedFinancialGate(h, run);
    const result = await h.withCreationFetch(() => run(h.hint));
    equal({ result, effects: sensitiveEffects(h), replies }, {
      result: { request_id: h.request_id, phase: "submission_unknown" }, effects: [1, 1, 1, 1], replies: 1,
    });
    equal(Object.isFrozen(result), true);
    equal(h.events.slice(-3), [automaticSign, automaticClaim, "POST"]);
    equal(h.mutations, [...pendingWrites, persist, automaticSign, automaticClaim]);
    equal(count(h, record), 0);
    const owner = h.winner(); ok(owner); clear(h); h.expire();
    phase(await run(h.hint), "attempt_pending", h.request_id);
    equal(sensitiveEffects(h), [0, 0, 0, 0]); equal(h.mutations, []); equal(h.winner(), owner);
    equal(count(h, record), 0); equal(replies, 1);
  });
}

for (const fault of ["lost", "malformed", "wrong nonce", "historical"]) {
  Deno.test(`automatic claim ${fault} leaves one immutable winner; expired duplicate never re-arms`, async () => {
    const h = automaticFixture(fault), run = createAutomaticIssuanceProcessor(h.dependencies);
    await reachCapturedFinancialGate(h, run);
    phase(await h.withCreationFetch(() => run(h.hint)), fault === "historical" ? "attempt_pending" : "submission_unknown", h.request_id);
    equal(h.events.slice(-2), [automaticSign, automaticClaim]);
    equal(h.mutations, [...pendingWrites, persist, automaticSign, automaticClaim]);
    equal(sensitiveEffects(h), [1, 1, 1, 0]);
    const owner = h.winner(); ok(owner); clear(h); h.expire();
    phase(await run(h.hint), "attempt_pending", h.request_id);
    const beforeCoverage = [...prefix(h), ...earlyHistory, automaticObservation];
    equal(h.events.slice(0, beforeCoverage.length), beforeCoverage);
    equal([count(h, "income"), count(h, "history"), count(h, "account"), count(h, freshObservation)], [1, 1, 0, 0]);
    equal(sensitiveEffects(h), [0, 0, 0, 0]); equal(h.mutations, []); equal(h.winner(), owner);
  });
}

Deno.test("resume-only records inclusion once; only a present current CB is positive", async () => {
  for (const included of ["success", "failed"] as const) {
    const h = fixture(), run = createAutomaticIssuanceProcessor(h.dependencies);
    // Seed legacy public journals directly: new automatic issuance no longer
    // runs the old signing path or POST just to provide historical evidence.
    await seedLegacyAttempt(h); const owner = h.attempt(); ok(owner); clear(h);
    h.modes.include = included;
    phase(await run(h.hint), "history_pending");
    equal(h.mutations, [discovery, history]);
    equal([count(h, "income"), count(h, "history"), count(h, "key"), count(h, "POST")], [1, 1, 0, 0]); clear(h);
    const observed = included === "success" ? "included_unobserved" : "issuance_failed";
    phase(await run(h.hint), observed);
    equal(h.mutations, [history, record]); equal(h.attempt(), owner);
    equal([count(h, "key"), count(h, "account"), count(h, "POST"), count(h, "/")], [0, 0, 0, included === "success" ? 1 : 0]); clear(h);
    h.modes.present = true;
    phase(await run(h.hint), included === "success" ? "cb_observed" : observed);
    equal(h.mutations, []); equal(h.attempt(), owner);
    equal([count(h, "income"), count(h, "history"), count(h, "key"), count(h, "POST"), count(h, "/ledgers?limit=1&order=desc")],
      [0, 0, 0, 0, included === "success" ? 2 : 0]);
  }
});

Deno.test("scope mismatch and live revocation never reach source or a legacy RPC", async () => {
  for (const fault of ["admission", outcome, attempt, "namespace"] as const) {
    const h = fixture(), run = createAutomaticIssuanceProcessor(h.dependencies);
    h.modes.wrongNamespace = fault === "namespace"; h.modes.deny = fault;
    await (fault === "namespace" ? error(run(h.hint), "automatic_issuance_unavailable", 503) :
      error(run(h.hint), "unauthorized_issuance_service_scope", 403));
    const expected = ["admission", ...(fault === "admission" ? [] : [outcome]), ...(fault === attempt ? [attempt] : [])];
    equal(h.events, [...h.paymentPaths, ...expected]); equal(h.calls.length, expected.length);
    equal(h.mutations, fault === "admission" ? [] : ["admission"]); equal(h.attempt(), null);
  }
});

Deno.test("automatic claim scope revocation stays 403 and never posts", async () => {
  const h = automaticFixture("denied"), run = createAutomaticIssuanceProcessor(h.dependencies);
  await reachCapturedFinancialGate(h, run);
  await h.withCreationFetch(() => error(run(h.hint), "unauthorized_issuance_service_scope", 403));
  equal(h.events.at(-1), automaticClaim); equal(sensitiveEffects(h), [1, 1, 1, 0]);
  equal(h.mutations, [...pendingWrites, persist, automaticSign]); equal(h.winner(), null);
});

Deno.test("unaligned account fails before intent, signature, or transport", async () => {
  const h = fixture(true), run = createAutomaticIssuanceProcessor(h.dependencies);
  const read = h.dependencies.source.readAccountAtCheckpoint;
  h.dependencies.source.readAccountAtCheckpoint = async () => {
    const account = await read(); return { ...account, anchor: { ...account.anchor, sequence: account.anchor.sequence + 1 } };
  };
  const runWithDrift = createAutomaticIssuanceProcessor(h.dependencies);
  await reachCapturedFinancialGate(h, run); // Preserve captured ports for the coverage checkpoint.
  await error(runWithDrift(h.hint), "automatic_issuance_unavailable", 503);
  equal(h.mutations, [history, "d1_record_operating_credit"]);
  equal(h.events.at(-1), "account"); equal(h.attempt(), null);
});

const evidence = "d1_load_automatic_successor_evidence";
const persist = "d1_record_automatic_financial_observation";
const credit = "d1_record_operating_credit";
const hold = "d1_record_issuance_fee_commitment";
const pendingWrites = [history, credit, "d1_register_issuance_intent", "d1_reserve_issuance_sequence",
  "d1_save_unsigned_transaction", hold];
const sensitiveEffects = (h: H) => [count(h, "key"), count(h, sign) + count(h, "d1_record_automatic_signed_transaction"),
  count(h, claim) + count(h, "d1_claim_automatic_submission_attempt"), count(h, "POST")];

async function reachCapturedFinancialGate(h: H, run: ReturnType<typeof createAutomaticIssuanceProcessor>) {
  const progress = async (phase: string) => {
    const result = await run(h.hint);
    equal(result, { request_id: h.request_id, phase });
    equal(Object.isFrozen(result), true);
  };
  await progress("discovery_pending");
  equal(h.events, [...prefix(h), ...earlyHistory, ...coverage.slice(0, 3)]);
  equal(h.mutations, ["admission", discovery]); clear(h);
  await progress("history_pending");
  equal(h.events, [...prefix(h), ...earlyHistory, ...coverage]);
  equal(h.mutations, [discovery, history]); clear(h);
}

Deno.test("U1 persists the canonical PG-matching observation before opening the key boundary", async () => {
  const h = fixture(true), run = createAutomaticIssuanceProcessor(h.dependencies);
  await reachCapturedFinancialGate(h, run);
  // The captured fixture's signer port throws; even the positive control never signs.
  await h.withCreationFetch(() => error(run(h.hint), "automatic_issuance_unavailable", 503));
  equal(h.mutations, [...pendingWrites, persist], "the exact captured 072 request must be persisted before key access");
  equal(sensitiveEffects(h), [1, 0, 0, 0]);
  const observation = h.events.findIndex(event => event === persist || event === "d1_record_fresh_automatic_financial_observation");
  ok(observation > h.events.indexOf(evidence) && h.events.indexOf(evidence) >= 0 && observation < h.events.indexOf("key"));
  equal(h.attempt(), null);
});

for (const fault of ["evidence history", "unsigned hash", "fee ownership", "credit inventory", "account sequence", "account budget"] as const) {
  Deno.test(`U1 rejects inconsistent ${fault} before key, signed journal, claim or POST`, async () => {
    const h = fixture(true);
    let faultDelivered = false, unsignedReads = 0, feeReads = 0, accountReads = 0;
    const rpc = h.dependencies.client.rpc, read = h.dependencies.source.readAccountAtCheckpoint;
    h.dependencies.client.rpc = async (name, args) => {
      const result = await rpc(name, args);
      if (name === evidence && fault === "evidence history") {
        // Leave the PG digest untouched; a valid-looking hash cannot bind another history cursor.
        result.data.history.cursor = "0"; faultDelivered = true;
      }
      // Coordinator and fee recording must first see the genuine unsigned bytes/owner.
      if (args.p_operation === "d1_load_unsigned_transaction" && ++unsignedReads === 3 && fault === "unsigned hash") {
        result.data.transaction.transaction_hash = "0".repeat(64); faultDelivered = true;
      }
      if (args.p_operation === "d1_load_issuance_fee_commitments" && ++feeReads === 2 && fault === "fee ownership") {
        result.data.commitments[0].authorized_by = h.dependencies.teamFunders[0]; faultDelivered = true;
      }
      if (args.p_operation === "d1_load_operating_credit_state" && fault === "credit inventory") {
        result.data.receipt_count++; faultDelivered = true;
      }
      return result;
    };
    h.dependencies.source.readAccountAtCheckpoint = async () => {
      const account = await read();
      if (++accountReads === 1) return account;
      if (fault === "account sequence") {
        faultDelivered = true; return { ...account, sequence: (BigInt(account.sequence) + 1n).toString() };
      }
      if (fault === "account budget") {
        faultDelivered = true; return { ...account, native: { ...account.native, balance: "100000000" } };
      }
      return account;
    };
    const run = createAutomaticIssuanceProcessor(h.dependencies);
    await reachCapturedFinancialGate(h, run);
    const result = await h.withCreationFetch(() => run(h.hint).catch((cause: unknown) => cause));
    ok(faultDelivered, `${fault} must be delivered through the public processor ports`);
    const effects = sensitiveEffects(h);
    equal(effects, [0, 0, 0, 0], `${fault}: [key, signed journal, claim, POST]=${JSON.stringify(effects)}`);
    equal(h.mutations, pendingWrites, "legitimate prerequisite writes remain; no financial observation may be written");
    equal(h.attempt(), null);
    const code = fault === "account budget" ? "automatic_financial_assembly_unavailable" :
      fault === "credit inventory" ? "operating_credit_unavailable" : "automatic_issuance_unavailable";
    ok(result instanceof Error);
    equal({ name: result.name, message: result.message, code: Reflect.get(result, "code"), status: Reflect.get(result, "status") },
      { name: "Error", message: code, code, status: 503 });
  });
}
