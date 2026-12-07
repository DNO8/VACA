import { deepStrictEqual as equal, rejects, strictEqual as same } from "node:assert/strict";
import { hash, Networks, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import {
  type AutomaticIssuanceRetirementDependencies as Dependencies,
  createAutomaticIssuanceRetirementProof,
} from "../../functions/d1-custody/automatic-issuance-retirement-proof.ts";
import { HorizonDiscoverySource, type PoolAccountObservation } from "../../functions/d1-custody/discovery-source.ts";
import type { InitialIssuanceOutcome } from "../../functions/d1-custody/initial-issuance-outcome.ts";

const address = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n)); // Public bytes only.
const scope = { actor: address(1), pool: address(2), namespace: "00000000-0000-4000-8000-000000000001",
  request_id: "00000000-0000-4000-8000-000000000002" };
const attemptId = "00000000-0000-4000-8000-000000000003";
const id = "00000000" + "a".repeat(64), tx = "b".repeat(64), ledgerHash = "c".repeat(64);
const checkpoint = { cursor: "0", through_ledger: 12, ledger_hash: "d".repeat(64), closed_at: 1000 };
const anchor = { sequence: 12, hash: checkpoint.ledger_hash, closedAt: 1000 };
const amount = "9007199254740993";
const invalid = "automatic_issuance_retirement_proof_unavailable";

function fixture() {
  const { pool, namespace, request_id } = scope;
  const identity = { pool, namespace, request_id, network: "TESTNET", revision: 1 };
  const reservation = { ...identity, kind: "d1_issuance_sequence_reservation", transaction_sequence: amount,
    observed_account_sequence: "9007199254740992", intent: { ...identity, kind: "d1_issuance_request_intent",
      preparation_input: { request_id, payment: { pool }, request: { deadline: "1970-01-01T00:10:00Z" } },
      preparation: { revision: 1, state: "allocated", request_id, allocation: {} } } };
  const signed_xdr = "AQID", envelope_hash = hash(Buffer.from(signed_xdr, "base64")).toString("hex");
  const shared = { ...identity, transaction_hash: tx, envelope_hash };
  const signed = { ...shared, kind: "d1_signed_transaction_journal", authorized_by: address(3),
    signed_xdr, reservation, snapshot_hash: "e".repeat(64) };
  const attempt = { ...shared, kind: "d1_submission_attempt", authorized_by: address(4),
    attempt_id: attemptId, reservation: structuredClone(reservation), claimed_at: 900, snapshot_hash: "f".repeat(64) };
  const historical = { pool, firstLedger: 8, anchor: { sequence: 15, hash: "e".repeat(64), closedAt: 1015 } };
  const raw = { transaction: { envelope_xdr: signed_xdr, result_xdr: "AAAA" }, ledger: { sequence: 10, hash: ledgerHash } };
  const observation: InitialIssuanceOutcome["observation"] = { network: "TESTNET", transactionHash: tx, source: pool,
    feePayer: pool, sequence: amount, feeChargedStroops: "100", feeBidStroops: "100", outcome: "success",
    ledger: 10, ledgerHash, closedAt: 990, pagingToken: "42949677056", envelopeXdr: signed_xdr,
    resultXdr: "AAAA", operationTypes: [14], poolOperationSourceIndices: [0], context: historical, raw };
  const observed: InitialIssuanceOutcome = { kind: "d1_initial_issuance_outcome", revision: 1,
    observation, outcome: "success", claimableBalanceId: id };
  const outcome = { ...shared, attempt_id: attemptId, authorized_by: address(5), kind: "d1_issuance_outcome_journal",
    outcome_hash: "a".repeat(64), observed_outcome: structuredClone(observed) as InitialIssuanceOutcome };
  const state = { kind: "d1_discovery_state", revision: 1, pool, namespace, network: "TESTNET", first_ledger: 8,
    checkpoint: { ...checkpoint }, coverage_complete: true };
  const account: PoolAccountObservation = { pool, networkPassphrase: Networks.TESTNET, anchor: { ...anchor },
    sequence: amount, lastModifiedLedger: 10, baseFee: "100", baseReserve: "5000000",
    native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [],
    account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } };
  const calls: string[] = [];
  const bound = { ...scope };
  const effective = { now: 1029, observed } as { now: number; observed: InitialIssuanceOutcome };
  const journals = { signed, attempt, outcome } as { signed: typeof signed | null; attempt: typeof attempt | null; outcome: typeof outcome | null };
  const deps: Dependencies = {
    async loadJournals(context) { calls.push("journals"); equal(context, scope); same(Object.isFrozen(context), true); return journals; },
    async loadDiscoveryState(context) { calls.push("checkpoint"); equal(context, scope); return state; },
    verifyOutcome(key, xdr, input) {
      calls.push("verify"); equal([key, xdr, input], [pool, signed_xdr, { context: historical, ...raw }]);
      return effective.observed;
    },
    source: { async readAccountAtCheckpoint(context) {
      calls.push("account"); equal(context, { pool, firstLedger: 8, checkpoint: state.checkpoint });
      same(Object.isFrozen(context), true); same(Object.isFrozen(context.checkpoint), true); return account;
    } },
    now() { calls.push("clock"); return effective.now; },
  };
  return { account, bound, calls, deps, effective, journals, signed, attempt, outcome, state };
}
type Fixture = ReturnType<typeof fixture>;
const prepare = (f: Fixture) => createAutomaticIssuanceRetirementProof(f.bound, f.deps);
const all = ["journals", "verify", "checkpoint", "account", "clock"];
const error = (promise: Promise<unknown>, code = invalid) => rejects(promise, { name: "Error", code, message: code,
  status: code === invalid ? 503 : 409 });
const proof = { namespace: scope.namespace, pool: scope.pool, networkPassphrase: Networks.TESTNET,
  anchor, sequence: amount, lastModifiedLedger: 10 };

Deno.test("historical exact-success replay prepares only immutable account projection after the reader", async () => {
  const f = fixture(), run = prepare(f);
  const result = await run(); equal(result, proof); equal(f.calls, all);
  same(Object.isFrozen(result), true); same(Object.isFrozen(result.anchor), true);
  f.account.anchor.hash = "0".repeat(64); equal(result, proof);
});

Deno.test("identity and ports are captured; extra invocation objects cannot provide evidence", async () => {
  const f = fixture(), deps = { ...f.deps }, original = deps.loadJournals;
  deps.loadJournals = async (identity) => {
    const result = await original(identity);
    f.bound.pool = address(6); f.bound.actor = address(7); f.bound.namespace = attemptId; f.bound.request_id = attemptId;
    deps.verifyOutcome = () => { throw Error("rebound verifier"); };
    deps.source = undefined;
    return result;
  };
  const run = createAutomaticIssuanceRetirementProof(f.bound, deps);
  equal(await Reflect.apply(run, null, [{ ...f.bound, signed: null, account: null, verifyOutcome: null }]), proof);
  equal(f.calls, all);
});

const rejected: [string, (f: Fixture) => void, string[], string?][] = [
  ["no attempt", f => { f.journals.attempt = f.journals.outcome = null; }, ["journals"], "automatic_issuance_retirement_pending"],
  ["attempt but no included outcome", f => { f.journals.outcome = null; }, ["journals"], "automatic_issuance_retirement_unknown"],
  ["outcome without attempt", f => { f.journals.attempt = null; }, ["journals"]],
  ["attempt without signed receipt", f => { f.journals.signed = null; }, ["journals"]],
  ["wrong signed request", f => { f.signed.request_id = attemptId; }, ["journals"]],
  ["wrong attempt namespace", f => { f.attempt.namespace = attemptId; }, ["journals"]],
  ["wrong outcome pool", f => { f.outcome.pool = address(7); }, ["journals"]],
  ["wrong outcome attempt", f => { f.outcome.attempt_id = scope.request_id; }, ["journals"]],
  ["transaction hash mismatch", f => { f.attempt.transaction_hash = ledgerHash; }, ["journals"]],
  ["envelope hash mismatch", f => { f.outcome.envelope_hash = ledgerHash; }, ["journals"]],
  ["reservation mismatch", f => { f.attempt.reservation.transaction_sequence = "9007199254740994"; }, ["journals"]],
  ["nested payment pool", f => { for (const r of [f.signed.reservation, f.attempt.reservation]) r.intent.preparation_input.payment.pool = address(7); }, ["journals"]],
  ["nested allocated request", f => { for (const r of [f.signed.reservation, f.attempt.reservation]) r.intent.preparation.request_id = attemptId; }, ["journals"]],
  ["nested unallocated state", f => { for (const r of [f.signed.reservation, f.attempt.reservation]) r.intent.preparation.state = "pending"; }, ["journals"]],
  ["wrong CB id", f => { f.outcome.observed_outcome = { ...f.effective.observed, outcome: "success", claimableBalanceId: "00000000" + "0".repeat(64) }; }, all.slice(0, 2)],
  ["wrong observation", f => { f.outcome.observed_outcome.observation.ledgerHash = "0".repeat(64); }, all.slice(0, 2)],
  ["verified included failure", f => {
    f.effective.observed = { ...f.effective.observed, outcome: "failed", claimableBalanceId: null,
      observation: { ...f.effective.observed.observation, outcome: "failed" } };
    f.outcome.observed_outcome = structuredClone(f.effective.observed);
  }, all.slice(0, 2), "automatic_issuance_retirement_failed"],
  ["incomplete discovery", f => { f.state.coverage_complete = false; }, all.slice(0, 3)],
  ["wrong first ledger", f => { f.state.first_ledger = 9; }, all.slice(0, 3)],
  ["wrong account network", f => { Reflect.set(f.account, "networkPassphrase", Networks.PUBLIC); }, all.slice(0, 4)],
  ["wrong observed account", f => { f.account.pool = address(7); }, all.slice(0, 4)],
  ["account head hash mismatch", f => { f.account.anchor.hash = ledgerHash; }, all.slice(0, 4)],
  ["account head time mismatch", f => { f.account.anchor.closedAt--; }, all.slice(0, 4)],
  ["head not later than actual inclusion", f => { f.account.anchor.sequence = f.state.checkpoint.through_ledger = 10; }, all.slice(0, 4)],
  ["head close before actual inclusion", f => { f.account.anchor.closedAt = f.state.checkpoint.closed_at = 989; }, all.slice(0, 4)],
  ["last modified before inclusion", f => { f.account.lastModifiedLedger = 9; }, all.slice(0, 4)],
  ["last modified after head", f => { f.account.lastModifiedLedger = 13; }, all.slice(0, 4)],
  ["bigint floor one below", f => { f.account.sequence = "9007199254740992"; }, all.slice(0, 4)],
  ["noncanonical account sequence", f => { f.account.sequence = "0" + amount; }, all.slice(0, 4)],
  ["30s old exactly", f => { f.effective.now = 1030; }, all],
  ["3s future", f => { f.effective.now = 997; }, all],
];
for (const [name, mutate, calls, code] of rejected) {
  Deno.test(`rejects ${name} without downstream work`, async () => {
    const f = fixture(); mutate(f);
    await error(prepare(f)(), code); equal(f.calls, calls);
  });
}

Deno.test("accepts 2s future skew, upper last-modified bound and later decimal sequence", async () => {
  const f = fixture(); f.effective.now = 998; f.account.lastModifiedLedger = 12; f.account.sequence = "9007199254740994";
  equal(await prepare(f)(), { ...proof, sequence: f.account.sequence, lastModifiedLedger: 12 }); equal(f.calls, all);
});

Deno.test("freshness uses time after the reader; it does not retry when the reader fails", async () => {
  const f = fixture(), reader = f.deps.source!;
  const source = { async readAccountAtCheckpoint(...args: Parameters<typeof reader.readAccountAtCheckpoint>) {
    const account = await reader.readAccountAtCheckpoint(...args); f.effective.now++; return account;
  } };
  await error(createAutomaticIssuanceRetirementProof(f.bound, { ...f.deps, source })()); equal(f.calls, all);
  f.calls.length = 0;
  const broken = { readAccountAtCheckpoint() { f.calls.push("account"); return Promise.reject(new Error("head changed")); } };
  await error(createAutomaticIssuanceRetirementProof(f.bound, { ...f.deps, source: broken })()); equal(f.calls, all.slice(0, 4));
});

Deno.test("default SDK rejects opaque 030/032 bytes before any checkpoint/account work", async () => {
  const f = fixture(); const { verifyOutcome: _, ...deps } = f.deps;
  await error(createAutomaticIssuanceRetirementProof(f.bound, deps)()); equal(f.calls, ["journals"]);
});

Deno.test("existing account reader checks Testnet account then the latest header (offline transport)", async () => {
  const f = fixture(), { pool } = scope;
  const source = new HorizonDiscoverySource(input => {
    const url = new URL(String(input)); f.calls.push(url.pathname + url.search);
    return Promise.resolve(Response.json(url.pathname === "/" ? { network_passphrase: Networks.TESTNET,
      history_elder_ledger: 8, history_latest_ledger: 12 } : url.pathname === "/accounts/" + pool ? {
      id: pool, account_id: pool, sequence: amount, last_modified_ledger: 10, subentry_count: 0, num_sponsoring: 0,
      num_sponsored: 0, balances: [{ asset_type: "native", balance: "10.0000000", selling_liabilities: "0.0000000",
        buying_liabilities: "0.0000000" }], signers: [{ key: pool, type: "ed25519_public_key", weight: 1 }],
      thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
    } : { _embedded: { records: [{ sequence: 12, hash: anchor.hash, closed_at: "1970-01-01T00:16:40Z",
      base_fee_in_stroops: 100, base_reserve_in_stroops: 5000000 }] } }));
  });
  equal(await createAutomaticIssuanceRetirementProof(f.bound, { ...f.deps, source })(), proof);
  equal(f.calls, ["journals", "verify", "checkpoint", "/", "/accounts/" + pool, "/ledgers?limit=1&order=desc", "clock"]);
});
