import { deepStrictEqual as equal, rejects, strictEqual as same } from "node:assert/strict";
import { Account, Asset, Claimant, hash, Keypair, Networks, Operation, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import { createAutomaticIssuanceRetirementProof, type AutomaticIssuanceRetirementDependencies } from "../../functions/d1-custody/automatic-issuance-retirement-proof.ts";
import { parseInitialIssuanceOutcome } from "../../functions/d1-custody/initial-issuance-outcome.ts";

// Public deterministic test seeds only. Every transaction expired in January 1970.
function fixture() {
  const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 201));
  const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 202));
  const pool = key.publicKey(), actor = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 203));
  const namespace = "00000000-0000-4000-8000-000000000011", request_id = "00000000-0000-4000-8000-000000000012";
  const attempt_id = "00000000-0000-4000-8000-000000000013", identity = { namespace, pool, request_id, revision: 1, network: "TESTNET" };
  const predicate = Claimant.predicateBeforeAbsoluteTime("1300");
  const tx = new TransactionBuilder(new Account(pool, "9007199254740993"), { fee: "500", networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: 1030 } }).addOperation(Operation.createClaimableBalance({
      asset: Asset.native(), amount: "2.0000001", claimants: [new Claimant(other.publicKey(), predicate),
        new Claimant(pool, Claimant.predicateNot(predicate))],
    })).build();
  tx.sign(key);
  same(tx.timeBounds?.maxTime, "1030");
  const id = tx.getClaimableBalanceId(0), ledgerHash = "c".repeat(64), time = "1970-01-01T00:16:40Z";
  function result(balanceId: string) {
    const op = xdr.OperationResult.opInner(xdr.OperationResultTr.createClaimableBalance(
      xdr.CreateClaimableBalanceResult.createClaimableBalanceSuccess(xdr.ClaimableBalanceId.fromXDR(balanceId, "hex"))));
    return new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString("123"), result: xdr.TransactionResultResult.txSuccess([op]),
      ext: xdr.TransactionResultExt.fromXDR("AAAAAA==", "base64") }).toXDR("base64");
  }
  const raw = { context: { pool, firstLedger: 8, anchor: { sequence: 10, hash: ledgerHash, closedAt: 1000 } },
    ledger: { sequence: 10, hash: ledgerHash, closed_at: time }, transaction: {
      hash: tx.hash().toString("hex"), ledger: 10, created_at: time, source_account: pool, source_account_sequence: tx.sequence,
      fee_account: pool, fee_charged: "123", max_fee: "500", successful: true, operation_count: 1,
      paging_token: ((10n << 32n) + (1n << 12n)).toString(), envelope_xdr: tx.toXDR(), result_xdr: result(id),
    } };
  const reservation = { ...identity, kind: "d1_issuance_sequence_reservation", transaction_sequence: tx.sequence,
    observed_account_sequence: "9007199254740993", intent: { ...identity, kind: "d1_issuance_request_intent",
      preparation_input: { request_id, payment: { pool }, request: { deadline: "1970-01-01T00:21:40Z" } },
      preparation: { revision: 1, state: "allocated", request_id, allocation: {} } } };
  const shared = { ...identity, transaction_hash: raw.transaction.hash, envelope_hash: hash(Buffer.from(tx.toXDR(), "base64")).toString("hex"), authorized_by: actor };
  const signed = { ...shared, kind: "d1_signed_transaction_journal", signed_xdr: tx.toXDR(), reservation, snapshot_hash: "e".repeat(64) };
  const attempt = { ...shared, kind: "d1_submission_attempt", attempt_id, reservation: structuredClone(reservation), claimed_at: 999, snapshot_hash: "f".repeat(64) };
  const outcome = { ...shared, kind: "d1_issuance_outcome_journal", attempt_id, outcome_hash: "a".repeat(64),
    observed_outcome: structuredClone(parseInitialIssuanceOutcome(pool, tx.toXDR(), raw)) };
  const scope = { actor, pool, namespace, request_id }, journals = { signed, attempt, outcome }, calls: string[] = [];
  const anchor = { sequence: 12, hash: "d".repeat(64), closedAt: 2000 };
  const checkpoint = { cursor: raw.transaction.paging_token, through_ledger: anchor.sequence, ledger_hash: anchor.hash, closed_at: anchor.closedAt };
  const deps: AutomaticIssuanceRetirementDependencies = {
    async loadJournals(bound) { calls.push("journals"); equal(bound, scope); return journals; },
    async loadDiscoveryState(bound) { calls.push("checkpoint"); equal(bound, scope); return {
      kind: "d1_discovery_state", revision: 1, namespace, pool, network: "TESTNET", first_ledger: 8, checkpoint, coverage_complete: true,
    }; },
    source: { async readAccountAtCheckpoint(bound) { calls.push("account"); equal(bound, { pool, firstLedger: 8, checkpoint }); return {
      pool, networkPassphrase: Networks.TESTNET, anchor, sequence: tx.sequence, lastModifiedLedger: 10, baseFee: "100", baseReserve: "5000000",
      native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 },
    }; } },
    now() { calls.push("clock"); return 2029; },
    // Deliberately no verifyOutcome override: the actual SDK verifies the signature and result.
  };
  return { tx, other, scope, journals, calls, deps, result, anchor };
}
Deno.test("default SDK accepts expired synthetic signed inclusion and produces immutable retirement proof", async () => {
  const f = fixture(), before = JSON.stringify(f.journals);
  const proof = await createAutomaticIssuanceRetirementProof(f.scope, f.deps)();
  equal(proof, { namespace: f.scope.namespace, pool: f.scope.pool, networkPassphrase: Networks.TESTNET,
    anchor: f.anchor, sequence: f.tx.sequence, lastModifiedLedger: 10 });
  equal(f.calls, ["journals", "checkpoint", "account", "clock"]);
  same(JSON.stringify(f.journals), before); same(Object.isFrozen(proof), true); same(Object.isFrozen(proof.anchor), true);
});
for (const change of ["unsigned", "foreign signature", "forged CB ID"]) Deno.test(`default SDK rejects ${change} before account evidence`, async () => {
  const f = fixture(), { signed, attempt, outcome } = f.journals, observation = outcome.observed_outcome.observation;
  if (change === "forged CB ID") {
    const id = "00000000" + "f".repeat(64), result_xdr = f.result(id);
    Object.assign(outcome.observed_outcome, { claimableBalanceId: id });
    Object.assign(observation, { resultXdr: result_xdr }); Object.assign(observation.raw.transaction, { result_xdr });
  } else {
    const tx = TransactionBuilder.fromXDR(f.tx.toXDR(), Networks.TESTNET);
    if (!(tx instanceof Transaction)) throw Error("synthetic ordinary transaction required");
    tx.signatures.splice(0); if (change === "foreign signature") tx.sign(f.other);
    const bytes = tx.toXDR(), envelope_hash = hash(Buffer.from(bytes, "base64")).toString("hex");
    Object.assign(signed, { signed_xdr: bytes, envelope_hash }); Object.assign(attempt, { envelope_hash }); Object.assign(outcome, { envelope_hash });
    Object.assign(observation, { envelopeXdr: bytes }); Object.assign(observation.raw.transaction, { envelope_xdr: bytes });
  }
  const before = JSON.stringify(f.journals);
  await rejects(createAutomaticIssuanceRetirementProof(f.scope, f.deps)(), { code: "automatic_issuance_retirement_proof_unavailable", status: 503 });
  equal(f.calls, ["journals"]); same(JSON.stringify(f.journals), before);
});
