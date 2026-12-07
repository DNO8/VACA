import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import { hash, Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { authorizeAndSubmitAutomaticIssuance, submitAutomaticIssuance,
  withAutomaticSubmissionAuthorization } from "../../functions/d1-custody/automatic-issuance-submission.ts";
import { planIssuance } from "../../functions/d1-custody/issuance-plan.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_submission_unavailable"]);
  return true;
};
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const request = "00000000-0000-4000-8000-000000000081";
const scope = { namespace: "00000000-0000-4000-8000-000000000900", pool: signer.publicKey(), actor: key(3), requestId: request };
const identity = { namespace: scope.namespace, pool: scope.pool, network: "TESTNET", request_id: request, revision: 1 };
const attemptId = "00000000-0000-4000-8000-000000000190";
const otherId = "00000000-0000-4000-8000-000000000199";
const snapshotHash = "2".repeat(64), winningB = "3".repeat(64);
const payment = { transaction_hash: "b".repeat(64), operation_id: String((903n << 32n) + 4097n),
  pool: scope.pool, donor: key(7), asset: { type: "native" as const }, amount: "2.0000000" };
const allocation = { version: 1 as const, incident_id: "synthetic", donor: payment.donor, beneficiary: key(8),
  asset: payment.asset, amount: payment.amount, deadline: "1970-01-01T00:21:40Z" };
const preparation = { request: allocation, payment, confirmed_at: 1000, ledger: 903, memo_hash: "d".repeat(64),
  request_id: request, authorized_by: scope.actor };
const reservation = { ...identity, kind: "d1_issuance_sequence_reservation", transaction_sequence: "11",
  observed_account_sequence: "10", intent: { ...identity, kind: "d1_issuance_request_intent",
    preparation_input: preparation, preparation: { revision: 1, state: "allocated", request_id: request,
      allocation: { state: "allocated", allocated_at: "1970-01-01T00:16:41Z", payment, allocated_amount: payment.amount,
        reservation: { state: "reserved", reserved_at: "1970-01-01T00:16:41Z", request_id: request,
          request: allocation, authorized_by: scope.actor } } } } };
const plan = planIssuance(preparation, { pool: scope.pool, networkPassphrase: Networks.TESTNET, sequence: "10", fee: "100", now: 1000 });
const tx = TransactionBuilder.fromXDR(plan.unsignedXdr, Networks.TESTNET);
ok(tx instanceof Transaction);
const transactionHash = tx.hash().toString("hex");
tx.sign(signer);
const xdr = tx.toXDR(), envelopeHash = hash(Buffer.from(xdr, "base64")).toString("hex");
const anchor = { sequence: 903, hash: "0".repeat(64), closedAt: 1000 };
const record1 = {
  network: "TESTNET" as const, transactionHash: "b".repeat(64), source: key(7),
  sequence: "11", feePayer: key(7), feeChargedStroops: "100", feeBidStroops: "100",
  outcome: "success" as const, ledger: 903, ledgerHash: "f".repeat(64), closedAt: 1000,
  pagingToken: String((903n << 32n) + 4096n), envelopeXdr: "AQID", resultXdr: "AAAA",
  operationTypes: [1], poolOperationSourceIndices: [0],
  raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "20000000", to: scope.pool } } },
  context: { pool: scope.pool, firstLedger: 900, checkpoint: null },
};
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const assembly = {
  preparation: wire(preparation),
  unsigned: { transactionHash, reservation: wire(reservation) },
  feeCommitments: wire([{ ...identity, kind: "d1_issuance_fee_commitment", authorized_by: scope.actor,
    reservation, issuance_fee_stroops: "100", future_refund_fee_stroops: "300", deadline: allocation.deadline }]),
  historyState: { coverage_complete: true, confirmedPoolFeesSpentStroops: "0" },
  creditState: { approvedOperatingCreditStroops: "50000000", discovery_state: {} },
  evidence: { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: scope.actor, namespace: scope.namespace, pool: scope.pool, request_id: request,
    anchor, history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 1 },
    entry_count: 0, evidence_hash: "1".repeat(64), entries: [] },
  creation: { kind: "d1_pool_creation_evidence", revision: 1, namespace: scope.namespace,
    network: "TESTNET", pool: scope.pool, firstLedger: 900, anchor,
    creation: { transactionHash: "d".repeat(64), operationId: "900000000001", operationIndex: 0,
      ledger: 900, closedAt: 1000, funder: key(7), startingBalanceStroops: "100000000" } },
  account: { baseFee: "100", baseReserve: "5000000",
    native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [],
    account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 },
    anchor, sequence: "10", lastModifiedLedger: 903 },
  historyRecords: [record1] as const,
  operatingCreditExclusions: [],
  approvedOperatingCreditStroops: "50000000",
  confirmedPoolFeesSpentStroops: "0",
  observedAt: 1000, expiresAt: 1030,
};
const signingAssembly = { ...assembly, grossPrincipal: [{ asset: { type: "native" as const }, stroops: "20000000" }],
  unissuedRefundOperationIds: [] };
const attemptRead = "d1_load_automatic_submission_attempt", signedRead = "d1_load_automatic_signed_transaction";
const observationRead = "d1_load_automatic_financial_observation", fresh = "d1_record_fresh_automatic_financial_observation";
const signWrite = "d1_record_automatic_signed_transaction", claim = "d1_claim_automatic_submission_attempt";
const denied = { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };
const forbidden = { status: 403, code: "unauthorized_issuance_service_scope" };
const metadata = { kind: "d1_automatic_submission_response", revision: 1, verification: "unverified", transactionHash };
const unknown = { ...metadata, disposition: "unknown", claimed: null, attemptId: null, snapshotHash };
const historical = (id: string, winningHash = snapshotHash) => ({ ...metadata, disposition: "historical_winner",
  claimed: false, attemptId: id, snapshotHash: winningHash });
const never = (): never => { throw Error("unexpected authority"); };

function fixture(fault = "") {
  const calls: string[] = [];
  let signed: Record<string, unknown> | null = null, winner: Record<string, unknown> | null = null;
  let snapshot: Record<string, unknown> | null = null, now = 1000;
  const otherActor = key(9);
  const observation = (hash: string) => ({ ...identity, kind: "d1_automatic_financial_observation",
    authorized_by: hash === snapshotHash ? scope.actor : otherActor, transaction_hash: transactionHash,
    snapshot_hash: hash, snapshot: hash === snapshotHash ? snapshot : { ...snapshot, actor: otherActor, expiresAt: 1029 } });
  const client: Parameters<typeof authorizeAndSubmitAutomaticIssuance>[0] = { async rpc(name, args) {
    calls.push(name);
    const ok = (data: unknown) => ({ data: wire(data), error: null });
    equal(args.p_request_id, request);
    if (name === fault) return denied;
    switch (name) {
      case attemptRead:
        return ok({ ...identity, kind: "d1_automatic_submission_attempt_lookup", attempt: winner,
          ...(fault === "wrong lookup scope" ? { pool: key(9) } : {}) });
      case signedRead:
        return ok({ ...identity, kind: "d1_automatic_signed_transaction_lookup", transaction: signed,
          ...(fault === "wrong lookup revision" ? { revision: 2 } : {}) });
      case observationRead: {
        const hash = String(args.p_snapshot_hash);
        equal([hash === snapshotHash || hash === winningB, snapshot !== null], [true, true]);
        const evidence = observation(hash);
        if (fault === "bad B" && hash === winningB) Object.assign(evidence, { transaction_hash: "f".repeat(64) });
        return ok({ ...identity, kind: "d1_automatic_financial_observation_lookup", snapshot_hash: hash,
          transaction_hash: transactionHash, observation: evidence });
      }
      case "d1_record_automatic_financial_observation":
      case fresh:
        snapshot = structuredClone(args.p_snapshot as Record<string, unknown>);
        return ok(name === fresh ? { ...identity, kind: "d1_fresh_automatic_financial_observation",
          authorized_by: scope.actor, transaction_hash: transactionHash, snapshot_hash: snapshotHash,
          observation: observation(snapshotHash), validated_at: 1000, expires_at: 1030 } : observation(snapshotHash));
      case signWrite:
        equal([args.p_snapshot_hash, args.p_signed_xdr], [snapshotHash, xdr]);
        signed = { ...identity, kind: "d1_automatic_signed_transaction_journal", authorized_by: scope.actor,
          transaction_hash: transactionHash, snapshot_hash: snapshotHash, signed_xdr: xdr, envelope_hash: envelopeHash, reservation };
        return ok(fault === "bad signed" ? { ...signed, envelope_hash: "f".repeat(64) } : signed);
      case claim: {
        equal(args.p_snapshot_hash, snapshotHash);
        const lostRace = fault === "race" || fault === "bad B";
        winner = { ...identity, kind: "d1_automatic_submission_attempt", authorized_by: lostRace ? otherActor : scope.actor,
          transaction_hash: transactionHash, envelope_hash: envelopeHash, snapshot_hash: lostRace ? winningB : snapshotHash,
          reservation, claimed_at: now, attempt_id: lostRace ? otherId : args.p_attempt_id };
        if (fault === "lost") throw Error("lost after commit");
        if (fault === "typed denial rejection") throw new CustodyError("unauthorized_issuance_service_scope", 403);
        if (fault === "malformed") return ok({ kind: "d1_automatic_submission_claim", revision: 1, claimed: true });
        if (fault === "expired while claiming") now = 1030;
        const patches: Record<string, Record<string, unknown>> = {
          "wrong nonce": { attempt_id: otherId }, "wrong owner": { namespace: request }, "wrong actor": { authorized_by: otherActor },
          "wrong receipt kind": { kind: "d1_submission_attempt" }, "wrong reservation": { reservation: {} },
        };
        return ok({ kind: "d1_automatic_submission_claim", revision: 1, claimed: !lostRace, attempt: { ...winner, ...patches[fault] } });
      }
      default: throw Error(`unexpected RPC ${name}`);
    }
  } };
  const sign = async (expires: number) => { calls.push("key"); equal(expires, 1030); return xdr; };
  return { client, sign, calls, now: () => now, expire() { now = 2000; }, state: () => structuredClone({ signed, winner }) };
}
const freshCalls = [attemptRead, signedRead, fresh, "key", signWrite, claim];

test("pre-signed compatibility entry records and one-shot claims without a transport action", async () => {
  const h = fixture();
  const response = await submitAutomaticIssuance(h.client, scope, { assembly, signedXdr: xdr, attemptId });
  equal(response, { ...metadata, disposition: "new_winner", claimed: true, attemptId, snapshotHash });
  equal(h.calls, [attemptRead, signedRead, "d1_record_automatic_financial_observation", signWrite, claim]);
});

test("exact new claim alone invokes the one-shot action with immutable signed bytes", async () => {
  const h = fixture();
  const result = await withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, h.sign, h.now, artifact => {
    h.calls.push("action");
    equal(artifact, { signedXdr: xdr, transactionHash, attempt: h.state().winner });
    equal([Object.isFrozen(artifact), Object.isFrozen(artifact.attempt), Object.isFrozen(artifact.attempt.reservation)], [true, true, true]);
    return "action result";
  });
  equal(result, { invoked: true, value: "action result", submission: { ...metadata, disposition: "new_winner",
    claimed: true, attemptId: h.state().winner?.attempt_id, snapshotHash } });
  equal(h.calls, [...freshCalls, "action"]);
});

test("losing claim and expired replay preserve the real A/B winner even for another reader", async () => {
  const h = fixture("race");
  equal(await withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, h.sign, h.now, never),
    { invoked: false, submission: historical(otherId, winningB) });
  equal(h.calls, [...freshCalls, observationRead]); // A was validated before this invocation's sign.
  const state = h.state(); h.expire(); h.calls.length = 0;
  const expired = { ...signingAssembly, expiresAt: -1 };
  const replay = await authorizeAndSubmitAutomaticIssuance(h.client, { ...scope, actor: key(10) }, expired, never);
  equal(replay, historical(otherId, winningB)); equal(Object.isFrozen(replay), true);
  equal(h.calls, [attemptRead, signedRead, observationRead, observationRead]); equal(h.state(), state);
});

for (const fault of ["lost", "malformed", "wrong nonce", "wrong owner", "wrong actor", "wrong receipt kind", "wrong reservation",
  "expired while claiming", "bad B"]) {
  test(`claim ${fault} does not invoke the action or re-arm on the next read`, async () => {
    const h = fixture(fault);
    equal(await withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, h.sign, h.now, never),
      { invoked: false, submission: unknown });
    equal(h.calls, fault === "bad B" ? [...freshCalls, observationRead] : freshCalls);
    const state = h.state(); ok(state.winner); h.expire(); h.calls.length = 0;
    const replay = () => authorizeAndSubmitAutomaticIssuance(h.client, scope, signingAssembly, never);
    if (fault === "bad B") await rejects(replay, unavailable);
    else equal(await replay(), historical(String(state.winner.attempt_id)));
    equal(h.calls, fault === "bad B" ? [attemptRead, signedRead, observationRead, observationRead] : [attemptRead, signedRead, observationRead]);
    equal(h.state(), state);
  });
}

test("a typed transport rejection after commit is unknown; only returned SQL denial is 403", async () => {
  const lost = fixture("typed denial rejection");
  equal(await withAutomaticSubmissionAuthorization(lost.client, scope, signingAssembly, lost.sign, lost.now, never),
    { invoked: false, submission: unknown });
  equal(lost.calls, freshCalls);
  const committed = lost.state(); ok(committed.winner);
  lost.expire(); lost.calls.length = 0;
  equal(await withAutomaticSubmissionAuthorization(lost.client, scope, signingAssembly, never, never, never),
    { invoked: false, submission: historical(String(committed.winner.attempt_id)) });
  equal(lost.calls, [attemptRead, signedRead, observationRead]); equal(lost.state(), committed);

  const refused = fixture(claim), rpc = refused.client.rpc.bind(refused.client);
  const snapshots: ReturnType<typeof refused.state>[] = [];
  refused.client.rpc = (name, args) => {
    if (name === claim) snapshots.push(refused.state());
    return rpc(name, args);
  };
  await rejects(() => withAutomaticSubmissionAuthorization(refused.client, scope, signingAssembly, refused.sign, refused.now, never), forbidden);
  equal(refused.calls, freshCalls); equal(snapshots.length, 1);
  const [beforeClaim] = snapshots;
  ok(beforeClaim?.signed); equal(beforeClaim.winner, null); equal(refused.state(), beforeClaim);
});

test("scope denial before signing and at claim is 403, not an unknown claim", async () => {
  for (const fault of [attemptRead, signedRead, fresh, claim]) {
    const h = fixture(fault);
    await rejects(() => withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, h.sign, h.now, never), forbidden);
    equal(h.calls, freshCalls.slice(0, freshCalls.indexOf(fault) + 1)); equal(h.state().winner, null);
    if (fault === claim) {
      const state = h.state(); h.calls.length = 0;
      equal(await withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, never, never, never),
        { invoked: false, submission: unknown });
      equal(h.calls, [attemptRead, signedRead, observationRead]); equal(h.state(), state);
    }
  }
});

test("malformed lookup or signed receipt before claim fails closed rather than returning unknown", async () => {
  for (const [fault, lastRpc] of [["wrong lookup scope", attemptRead], ["wrong lookup revision", signedRead], ["bad signed", signWrite]]) {
    const h = fixture(fault);
    await rejects(() => withAutomaticSubmissionAuthorization(h.client, scope, signingAssembly, h.sign, h.now, never), unavailable);
    equal(h.calls, freshCalls.slice(0, freshCalls.indexOf(lastRpc) + 1)); equal(h.state().winner, null);
  }
});

test("invalid scope, nonce or pre-signed envelope never issues an RPC", async () => {
  const h = fixture();
  for (const [owner, signedXdr, id] of [[{ ...scope, requestId: "nope" }, xdr, attemptId], [scope, "A QID", attemptId],
    [scope, "AQID", attemptId], [scope, plan.unsignedXdr, attemptId], [scope, xdr, "nope"]] as const) {
    await rejects(() => submitAutomaticIssuance(h.client, owner, { assembly, signedXdr, attemptId: id }), unavailable);
  }
  equal(h.calls, []); equal(h.state(), { signed: null, winner: null });
});
