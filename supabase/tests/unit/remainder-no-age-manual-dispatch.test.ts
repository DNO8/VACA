import { Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { RemainderHttpResponse } from "../../functions/d1-custody/remainder-http-contract.ts";
import { admin, cutoff, equal, manualRequest, namespace, pool, requestId } from "../fixtures/automatic-refund.ts";
import { manualDispatchFixture, record } from "../fixtures/remainder-no-age-manual-dispatch.ts";

type Fixture = Awaited<ReturnType<typeof manualDispatchFixture>>;
const rpcArgs = { p_request_id: requestId, p_authorized_by: admin };
const scope = { version: 2, network: "TESTNET", namespace, pool, requestId } as const;
const v2Actions = ["refund_remainder_status", "refund_remainder_reconcile"] as const;
const noSettlement = { beneficiaryClaimedAmount: null, donorRefundedAmount: null, remainingPrincipalAmount: null };
const claimSettlement = { ...noSettlement, beneficiaryClaimedAmount: "1.0000000" };
const acquisitionWrites = ["d1_record_discovery_page", "d1_record_transaction_page", "d1_record_beneficiary_claim"];
const remainderWrites = ["d1_record_remainder_candidate", "d1_record_remainder_financial_observation", "d1_claim_remainder_signing",
  "d1_record_signed_remainder", "d1_record_remainder_financial_observation", "d1_claim_remainder_submission_attempt"];

async function responseIs(response: Response, status: number, body: unknown) {
  const actual = await response.text();
  // Keep raw HTTP status, headers and body in the same assertion; never accept
  // an early 503 or a differently serialized DTO as the intended finance RED.
  equal({ status: response.status, headers: [...response.headers], body: actual }, {
    status, headers: [["cache-control", "no-store"], ["content-type", "application/json"]], body: JSON.stringify(body),
  });
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)]));
}

type PublicState = Pick<RemainderHttpResponse, "state" | "reason" | "settlement" | "refund" | "safeActions">;
function v2Body(f: Fixture, state: PublicState): unknown {
  // Lifecycle serializes the v2 DTO with recursively sorted keys.
  return ordered({ ...scope, verification: "unverified", deadline: f.deadline, donation: f.donation, ...state });
}
function pending(transactionHash: string): PublicState {
  return { state: "pending", reason: null, refund: { transactionHash, amount: "9.0000000", claimableBalanceId: null },
    settlement: claimSettlement, safeActions: v2Actions };
}

function decodeSigned(value: unknown): Transaction {
  if (typeof value !== "string") throw Error("expected persisted signed XDR");
  const tx = TransactionBuilder.fromXDR(value, Networks.TESTNET);
  if (!(tx instanceof Transaction) || tx.signatures.length !== 1) throw Error("expected one signed SDK transaction");
  equal(tx.source, pool);
  equal(Keypair.fromPublicKey(pool).verify(tx.hash(), tx.signatures[0].signature()), true);
  return tx;
}

async function positiveClaim(f: Fixture) {
  const claim = record((await f.readRpc("d1_load_beneficiary_claim")).claim);
  const acquisition = record(claim.acquisition), proved = record(acquisition.claim);
  equal([claim.kind, claim.request_id, claim.authorized_by, acquisition.positiveAcquisition],
    ["d1_beneficiary_claim_journal", requestId, admin, "pinned_testnet_horizon_beneficiary_transactions"]);
  equal([record(proved.original).claimableBalanceId, proved.claimedPrincipalStroops, proved.grossLessThisClaimStroops],
    [f.balanceId, "10000000", "90000000"]);
  equal(f.wire.gets.filter(path => [f.operationTail, f.transactionTail, f.beneficiaryPage].includes(path)),
    [f.operationTail, f.transactionTail, f.beneficiaryPage]);
  return claim;
}

async function savedRemainder(f: Fixture, builtAt: number) {
  const lookup = await f.readRpc("d1_load_remainder_submission_attempt");
  const attempt = record(lookup.attempt), journal = record(lookup.journal);
  const candidate = record(journal.candidate), signed = record(journal.transaction), claim = record(journal.claim);
  const tx = decodeSigned(signed.signed_xdr), transactionHash = tx.hash().toString("hex");
  equal([candidate.valid_until, tx.timeBounds?.minTime, tx.timeBounds?.maxTime, tx.sequence],
    [String(builtAt + 60), String(cutoff), String(builtAt + 60), "4"]);
  equal([candidate.transaction_hash, signed.transaction_hash, attempt.transaction_hash, claim.transaction_hash], Array(4).fill(transactionHash));
  equal([candidate.claimable_balance_id, candidate.remaining_stroops, attempt.authorized_by, attempt.claimed_at],
    [f.balanceId, "90000000", admin, builtAt]);
  equal([attempt.envelope_sha256, attempt.signing_nonce], [signed.envelope_sha256, claim.signing_nonce]);
  const member = await f.readRpc("d1_load_remainder_financial_observation", { ...rpcArgs, p_snapshot_hash: attempt.snapshot_hash });
  const observation = record(member.observation), snapshot = record(observation.snapshot), funding = record(snapshot.funding);
  equal([member.snapshot_hash, observation.snapshot_hash, claim.financial_snapshot_hash], Array(3).fill(attempt.snapshot_hash));
  equal([member.transaction_hash, observation.authorized_by, snapshot.observedAt], [transactionHash, admin, builtAt]);
  equal(snapshot.candidate, candidate);
  equal(record(funding.account).anchor, { sequence: 13, hash: "3".repeat(64), closedAt: cutoff });
  equal((await f.readRpc("d1_load_remainder_outcome")).outcome, null);
  return { attempt, candidate, signedXdr: signed.signed_xdr, transactionHash, snapshot, funding };
}

function expectNoAge(saved: Awaited<ReturnType<typeof savedRemainder>>) {
  const { attempt, snapshot, funding } = saved;
  // Assert own JSON properties as well as values; omission must not look like null.
  equal({ present: [Object.hasOwn(funding, "maximumAgeSeconds"), Object.hasOwn(funding, "expiresAt"), Object.hasOwn(snapshot, "expiresAt"),
    Object.hasOwn(attempt, "expires_at")], values: [funding.maximumAgeSeconds, funding.expiresAt, snapshot.expiresAt, attempt.expires_at] },
    { present: [true, true, true, true], values: [null, null, null, null] });
}

async function inert(f: Fixture, action: Parameters<typeof manualRequest>[0], status: number, body: unknown) {
  const before = await f.stored(), effects = f.effects(), writes = f.writes();
  await responseIs(await f.host(manualRequest(action, f.control.now)), status, body);
  equal(await f.stored(), before);
  equal(f.effects(), effects);
  equal(f.writes(), writes);
  equal(f.wire.faults, []);
}

Deno.test("S34 manual host fresh verified remainder persists the explicit no-age triple and never resends", async () => {
  const f = await manualDispatchFixture();
  const response = await f.host(manualRequest("refund_remainder", cutoff));
  equal(f.wire.faults, []);
  equal(response.status, 202);
  const acquired = await positiveClaim(f), saved = await savedRemainder(f, cutoff);
  equal(saved.candidate.acquisition_hash, acquired.acquisition_hash);
  const state = pending(saved.transactionHash);
  await responseIs(response, 202, v2Body(f, state));
  equal(f.writes(), [...acquisitionWrites, ...remainderWrites]);
  equal([f.effects().keys, f.effects().posts, f.wire.posts[0]], [1, 1, saved.signedXdr]);
  equal(f.wire.gets.includes(`/accounts/${pool}`), true);
  // Current finite host should successfully dispatch once, then fail HERE on
  // [30, cutoff+30, cutoff+30, cutoff+30], not on provider fixture setup.
  expectNoAge(saved);
  await inert(f, "refund_remainder_status", 200, v2Body(f, state));
  await inert(f, "refund_remainder", 202, v2Body(f, state));
  f.control.now = cutoff + 31;
  await inert(f, "refund_remainder_status", 200, v2Body(f, state));
  f.control.now = cutoff + 60;
  const unknown = v2Body(f, { ...state, state: "unknown", reason: "outcome_unresolved" });
  await inert(f, "refund_remainder_status", 200, unknown);
  await inert(f, "refund_remainder", 202, unknown);
});

Deno.test("S34 manual host dispatches a prospective remainder with a 31-second-old checkpoint", async () => {
  const f = await manualDispatchFixture();
  // Authenticate and acquire 039 through the actual host before moving its
  // fixture clock. No prepared candidate/observation or synthetic row injection.
  await responseIs(await f.host(manualRequest("refund_remainder_reconcile", cutoff)), 200, v2Body(f, {
    state: "not_started", reason: null, refund: null, settlement: claimSettlement,
    safeActions: ["refund_remainder", "refund_remainder_status"],
  }));
  equal(f.wire.faults, []);
  const acquired = await positiveClaim(f);
  equal(f.writes(), acquisitionWrites);
  equal([f.effects().keys, f.effects().posts, (await f.readRpc("d1_load_remainder_candidate")).candidate], [0, 0, null]);
  f.control.now = cutoff + 31;
  const response = await f.host(manualRequest("refund_remainder", f.control.now));
  equal(f.wire.faults, []);
  if (response.status !== 202) throw Error(`expected aged-evidence dispatch 202, got ${response.status} ${await response.text()}`);
  const saved = await savedRemainder(f, f.control.now);
  await responseIs(response, 202, v2Body(f, pending(saved.transactionHash)));
  equal(saved.candidate.acquisition_hash, acquired.acquisition_hash);
  equal(f.writes(), [...acquisitionWrites, ...remainderWrites]);
  equal([f.effects().keys, f.effects().posts, f.wire.posts[0]], [1, 1, saved.signedXdr]);
  expectNoAge(saved);
});

Deno.test("S34 manual host preserves command proof, DB membership and saved-confirmation cutoff", async () => {
  const f = await manualDispatchFixture(), before = await f.stored(), effects = f.effects();
  f.calls.length = 0;
  await responseIs(await f.host(manualRequest("refund_remainder", cutoff, true)), 401, { error: "invalid_signature" });
  await responseIs(await f.host(manualRequest("refund_remainder", cutoff - 61)), 401, { error: "stale_request" });
  equal(f.calls, []);
  f.control.deny = true;
  await responseIs(await f.host(manualRequest("refund_remainder", cutoff)), 403, { error: "unauthorized_admin_wallet" });
  equal(f.calls, ["d1_load_unsigned_transaction"]);
  f.control.deny = false;
  f.control.now = cutoff - 1;
  await responseIs(await f.host(manualRequest("refund_remainder", f.control.now)), 409, v2Body(f, {
    state: "not_due", reason: "deadline_not_reached", refund: null, settlement: noSettlement, safeActions: ["refund_remainder_status"],
  }));
  equal(f.effects(), effects);
  equal(f.writes(), []);
  equal(f.wire.faults, []);
  equal(await f.stored(), before);
});

Deno.test("S34 manual host preserves the post-claim transaction lifetime and one-shot ownership", async () => {
  const f = await manualDispatchFixture({ expireAfterRemainderClaim: true });
  await responseIs(await f.host(manualRequest("refund_remainder", cutoff)), 503, { error: "remainder_unavailable" });
  equal(f.wire.faults, []);
  equal(f.control.now, cutoff + 60);
  await positiveClaim(f);
  const saved = await savedRemainder(f, cutoff);
  equal(f.writes(), [...acquisitionWrites, ...remainderWrites]);
  equal([f.effects().keys, f.effects().posts], [1, 0]);
  const unknown = v2Body(f, { ...pending(saved.transactionHash), state: "unknown", reason: "outcome_unresolved" });
  await inert(f, "refund_remainder_status", 200, unknown);
  await inert(f, "refund_remainder", 202, unknown);
});

Deno.test("S34 manual host still submits full gross v1 with the original finite 30-second evidence", async () => {
  const f = await manualDispatchFixture({ lane: "full_gross" });
  const response = await f.host(manualRequest("refund", cutoff));
  equal(f.wire.faults, []);
  equal(response.status, 202);
  const lookup = await f.readRpc("d1_load_refund_submission_attempt");
  const attempt = record(lookup.attempt), journal = record(lookup.journal), signed = record(journal.transaction);
  const tx = decodeSigned(signed.signed_xdr), transactionHash = tx.hash().toString("hex");
  const body = { ...scope, version: 1, state: "unknown", verification: "unverified", deadline: f.deadline, donation: f.donation,
    refund: { transactionHash, amount: "10.0000000", claimableBalanceId: f.balanceId }, settlement: noSettlement,
    safeActions: ["refund_status", "refund_reconcile"], reason: "outcome_unresolved" };
  await responseIs(response, 202, body);
  const observation = record((await f.readRpc("d1_load_refund_financial_observation", { ...rpcArgs, p_snapshot_hash: attempt.snapshot_hash })).observation);
  const snapshot = record(observation.snapshot);
  equal([observation.observed_at, snapshot.observedAt, attempt.claimed_at], [cutoff, cutoff, cutoff]);
  equal([observation.expires_at, snapshot.expiresAt, attempt.expires_at], [cutoff + 30, cutoff + 30, cutoff + 30]);
  equal([observation.snapshot_hash, observation.transaction_hash, attempt.transaction_hash, tx.timeBounds?.maxTime],
    [attempt.snapshot_hash, transactionHash, transactionHash, String(cutoff + 60)]);
  equal([f.effects().keys, f.effects().posts, f.wire.posts[0]], [1, 1, signed.signed_xdr]);
  equal(f.wire.gets.includes(`/claimable_balances/${f.balanceId}`), true);
  equal(f.writes(), ["d1_record_refund_candidate", "d1_record_refund_financial_observation", "d1_claim_refund_signing",
    "d1_record_signed_refund_transaction", "d1_record_refund_financial_observation", "d1_claim_refund_submission_attempt"]);
  equal((await f.readRpc("d1_load_refund_outcome")).outcome, null);
  equal((await f.readRpc("d1_load_remainder_candidate")).candidate, null);
  await inert(f, "refund", 202, body);
});
