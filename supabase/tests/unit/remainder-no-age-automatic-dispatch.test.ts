import type { RemainderRejection } from "../../functions/d1-custody/remainder-rejection.ts";
import { admin, cutoff, equal, requestId } from "../fixtures/automatic-refund.ts";
import { assertResponse, automaticDispatchFixture, automaticTick, LANE, type AutomaticFixture,
  withNoRemainderAge } from "../fixtures/remainder-no-age-automatic-dispatch.ts";

const oldHeadNow = cutoff + 31;
const held = { processed: 1, held: 1, nextAfterRequestId: null };
const unavailable = { error: "refund_tick_unavailable" };
const lookupArgs = { p_request_id: requestId, p_authorized_by: admin };
const neutralWrites = ["d1_record_discovery_page", "d1_record_transaction_page"];
const claimedWrites = [...neutralWrites, "d1_record_beneficiary_claim"];
const remainderWrites = [...claimedWrites, "d1_record_remainder_candidate", "d1_record_remainder_financial_observation",
  "d1_claim_remainder_signing", "d1_record_signed_remainder", "d1_record_remainder_financial_observation",
  "d1_claim_remainder_submission_attempt"];
const postUrl = "https://horizon-testnet.stellar.org/transactions";

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("expected RPC record");
  return value as Record<string, unknown>;
}

async function read(f: AutomaticFixture, name: string, args: Record<string, unknown> = lookupArgs) {
  const { data, error } = await f.client.rpc(name, args);
  equal(error, null);
  return record(data);
}

const writes = (f: AutomaticFixture) => f.calls.filter(n => n.startsWith("d1_record_") || n.startsWith("d1_claim_"));

async function assertAcquiredClaim(f: AutomaticFixture) {
  const receipt = record((await read(f, "d1_load_beneficiary_claim")).claim);
  const acquisition = record(receipt.acquisition);
  equal([receipt.request_id, receipt.authorized_by, acquisition.positiveAcquisition],
    [requestId, admin, "pinned_testnet_horizon_beneficiary_transactions"]);
  const claim = record(acquisition.claim);
  equal([claim.requestId, claim.claimedPrincipalStroops, claim.grossLessThisClaimStroops], [requestId, "10000000", "90000000"]);
  return receipt;
}

async function assertRemainderReadback(f: AutomaticFixture, now: number, maximumAgeSeconds: number | null) {
  const acquiredClaim = await assertAcquiredClaim(f);
  const candidateLookup = await read(f, "d1_load_remainder_candidate");
  const candidate = record(candidateLookup.candidate);
  const fence = record((await read(f, "d1_load_refund_lane_fence")).fence);
  equal([fence.lane, fence.candidate_hash, candidateLookup.fence], [LANE.REMAINDER, candidate.transaction_hash, fence]);
  equal([candidate.acquisition_hash, Date.parse(String(candidate.deadline)) / 1000, candidate.valid_until, candidate.remaining_stroops],
    [acquiredClaim.acquisition_hash, cutoff, String(now + f.pageDependencies.transactionLifetimeSeconds), "90000000"]);

  const submission = await read(f, "d1_load_remainder_submission_attempt");
  const journal = record(submission.journal), attempt = record(submission.attempt), signed = record(journal.transaction);
  const snapshotHash = attempt.snapshot_hash;
  if (typeof snapshotHash !== "string" || typeof signed.signed_xdr !== "string") throw Error("missing saved signature or snapshot hash");
  const financialLookup = await read(f, "d1_load_remainder_financial_observation", { ...lookupArgs, p_snapshot_hash: snapshotHash });
  const financial = record(financialLookup.observation), snapshot = record(financial.snapshot), funding = record(snapshot.funding);
  equal([journal.candidate, snapshot.candidate, financial.authorized_by, attempt.authorized_by], [candidate, candidate, admin, admin]);
  equal([financialLookup.snapshot_hash, financial.snapshot_hash, signed.financial_snapshot_hash], [snapshotHash, snapshotHash, snapshotHash]);
  equal([financial.transaction_hash, signed.transaction_hash, attempt.transaction_hash],
    [candidate.transaction_hash, candidate.transaction_hash, candidate.transaction_hash]);
  equal([attempt.signing_nonce, attempt.envelope_sha256, attempt.claimed_at], [signed.signing_nonce, signed.envelope_sha256, now]);
  const account = record(funding.account), anchor = record(account.anchor);
  equal([anchor.closedAt, funding.startedAt, funding.observedAt, snapshot.observedAt], [cutoff, now, now, now]);
  // Distinguish own JSON null keys from omission, undefined and the string "null".
  equal([Object.hasOwn(funding, "maximumAgeSeconds"), Object.hasOwn(funding, "expiresAt"),
    Object.hasOwn(snapshot, "expiresAt"), Object.hasOwn(attempt, "expires_at")], [true, true, true, true]);
  const expiry = maximumAgeSeconds === null ? null : cutoff + maximumAgeSeconds;
  equal({ age: funding.maximumAgeSeconds, fundingExpiry: funding.expiresAt, snapshotExpiry: snapshot.expiresAt, attemptExpiry: attempt.expires_at },
    { age: maximumAgeSeconds, fundingExpiry: expiry, snapshotExpiry: expiry, attemptExpiry: expiry });
  equal((await read(f, "d1_load_remainder_outcome")).outcome, null); // ACK or retained 046 is not settlement.
  equal((await read(f, "d1_load_refund_candidate")).candidate, null);
  return signed.signed_xdr;
}

async function assertReconcileOnlyReplay(f: AutomaticFixture, tick: ReturnType<typeof automaticTick>) {
  const before = await f.stored(), counters = { ...f.counters };
  f.calls.length = 0;
  await assertResponse(await tick(), 200, held);
  equal(writes(f), neutralWrites);
  equal(f.counters, { ...counters, discovery: counters.discovery + 1, history: counters.history + 1, writes: counters.writes + 2 });
  equal(await f.stored(), before);
}

Deno.test("S34 automatic opt-in: authentic unfenced old funding saves null evidence, sends once and cannot resend", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  f.control.now = oldHeadNow; // Age the unchanged, mutually consistent provider/checkpoint fixture, not the claim or transaction.
  const tick = automaticTick(withNoRemainderAge(dependencies));
  equal((await read(f, "d1_load_refund_lane_fence")).fence, null);
  equal((await read(f, "d1_load_beneficiary_claim")).claim, null);
  const before = await f.stored(), counters = { ...f.counters };
  f.calls.length = 0;
  await assertResponse(await tick("bad"), 401, { error: "unauthorized" });
  equal(f.calls, []); equal(f.counters, counters); equal(postAttempts(), 0); equal(await f.stored(), before);

  f.calls.length = 0;
  await assertResponse(await tick(), 200, held);
  equal(writes(f), remainderWrites);
  equal([f.counters.discovery, f.counters.history, f.counters.balance, f.counters.signer, f.counters.transport, f.counters.writes],
    [1, 1, 1, 1, 9, remainderWrites.length]);
  const signedXdr = await assertRemainderReadback(f, oldHeadNow, null);
  equal(postAttempts(), 1);
  equal(posts, [{ url: postUrl, xdr: signedXdr, ackStatus: 200 }]);

  await assertReconcileOnlyReplay(f, tick);
  equal(postAttempts(), 1);
  equal(posts, [{ url: postUrl, xdr: signedXdr, ackStatus: 200 }]);
});

Deno.test("S34 automatic finite control reaches authentic claim and account rereads but holds the same old head", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  f.control.now = oldHeadNow;
  const readOwnership = () => Promise.all([read(f, "d1_load_refund_lane_fence"), read(f, "d1_load_refund_candidate"),
    read(f, "d1_load_remainder_candidate"), read(f, "d1_load_remainder_submission_attempt"), read(f, "d1_load_remainder_outcome")]);
  const ownership = await readOwnership();
  equal((await read(f, "d1_load_beneficiary_claim")).claim, null);
  f.calls.length = 0;
  await assertResponse(await automaticTick(dependencies)(), 200, held);
  // Funding reads the pinned account, checks it through observePoolCreation,
  // then rereads it directly before the final membership and finite age gates.
  equal(writes(f), claimedWrites);
  equal(f.counters, { discovery: 1, history: 1, balance: 1, account: 3, signer: 0, transport: 8, writes: 3 });
  await assertAcquiredClaim(f);
  equal(await readOwnership(), ownership);
  equal(postAttempts(), 0); equal(posts, []);
});

Deno.test("S34 automatic absent override retains finite remainder submission evidence", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  await assertResponse(await automaticTick(dependencies)(), 200, held);
  equal(writes(f), remainderWrites);
  equal([f.counters.signer, f.counters.transport, f.counters.writes], [1, 9, remainderWrites.length]);
  const signedXdr = await assertRemainderReadback(f, cutoff, f.financial.maximumAgeSeconds);
  equal(postAttempts(), 1);
  equal(posts, [{ url: postUrl, xdr: signedXdr, ackStatus: 200 }]);
});

Deno.test("S34 automatic opt-in leaves full-gross receipt expiry and submit authority finite", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture(LANE.FULL_GROSS);
  await assertResponse(await automaticTick(withNoRemainderAge(dependencies))(), 200, held);
  const expected = [...neutralWrites, "d1_record_refund_candidate", "d1_record_refund_financial_observation",
    "d1_claim_refund_signing", "d1_record_signed_refund_transaction", "d1_record_refund_financial_observation",
    "d1_claim_refund_submission_attempt"];
  equal(writes(f), expected);
  equal([f.counters.signer, f.counters.transport, f.counters.writes], [1, 1, expected.length]);
  const fence = record((await read(f, "d1_load_refund_lane_fence")).fence);
  const submission = await read(f, "d1_load_refund_submission_attempt");
  const attempt = record(submission.attempt), signed = record(record(submission.journal).transaction);
  const financial = record((await read(f, "d1_load_refund_financial_observation", { ...lookupArgs, p_snapshot_hash: attempt.snapshot_hash })).observation);
  const snapshot = record(financial.snapshot), expiry = cutoff + f.financial.maximumAgeSeconds;
  equal([fence.lane, fence.candidate_hash, financial.transaction_hash], [LANE.FULL_GROSS, signed.transaction_hash, signed.transaction_hash]);
  equal([financial.observed_at, snapshot.observedAt, attempt.claimed_at], [cutoff, cutoff, cutoff]);
  equal([financial.expires_at, snapshot.expiresAt, attempt.expires_at], [expiry, expiry, expiry]);
  equal([financial.snapshot_hash, signed.financial_snapshot_hash], [attempt.snapshot_hash, attempt.snapshot_hash]);
  equal((await read(f, "d1_load_remainder_candidate")).candidate, null);
  equal(postAttempts(), 1);
  equal(posts, [{ url: postUrl, xdr: signed.signed_xdr, ackStatus: 200 }]);
});

Deno.test("S34 automatic opt-in still holds stale full-gross selector presence", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture(LANE.FULL_GROSS);
  f.control.now = oldHeadNow;
  const policies: number[] = [];
  const source: typeof dependencies.source = { ...f.source, async readClaimableBalance(context) {
    policies.push(context.maximumAgeSeconds);
    // Keep the genuine balance identity and checkpoint hash; pin provider
    // presence to that same old ledger rather than the fixture's default clock.
    return { ...await f.source.readClaimableBalance(context), observedClosedAt: cutoff };
  } };
  const before = await f.stored();
  f.calls.length = 0;
  await assertResponse(await automaticTick(withNoRemainderAge({ ...dependencies, source }))(), 200, held);
  equal(policies, [f.financial.maximumAgeSeconds]);
  equal(writes(f), neutralWrites);
  equal(f.counters, { discovery: 1, history: 1, balance: 1, account: 0, signer: 0, transport: 0, writes: 2 });
  equal(postAttempts(), 0); equal(posts, []); equal(await f.stored(), before);
});

Deno.test("S34 automatic malformed present override fails closed without effects", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  const before = await f.stored(), counts = { ...f.counters };
  for (const value of [15, undefined, "null"]) {
    // Model malformed trusted-host inputs without a TS assertion or an HTTP field.
    const malformed = Object.defineProperty({ ...dependencies }, "remainderMaximumAgeSeconds", { value, enumerable: true });
    f.calls.length = 0;
    await assertResponse(await automaticTick(malformed)(), 503, unavailable);
    equal(f.calls, []); equal(f.counters, counts); equal(postAttempts(), 0); equal(posts, []); equal(await f.stored(), before);
  }
});

Deno.test("S34 automatic opt-in still holds before saved confirmation plus 300 seconds", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  f.control.now = cutoff - 1;
  const before = await f.stored(), counts = { ...f.counters };
  f.calls.length = 0;
  await assertResponse(await automaticTick(withNoRemainderAge(dependencies))(), 200, held);
  equal(f.calls, ["d1_list_due_refund_originals", "d1_load_refund_lane_fence", "d1_load_unsigned_transaction"]);
  equal(f.counters, counts); equal(postAttempts(), 0); equal(posts, []); equal(await f.stored(), before);
});

Deno.test("S34 automatic opt-in still rejects POST at transaction expiry after the durable claim ACK", async () => {
  const { f, dependencies, posts, postAttempts } = await automaticDispatchFixture();
  f.control.now = oldHeadNow;
  const until = oldHeadNow + dependencies.transactionLifetimeSeconds;
  const rejections: RemainderRejection[] = [];
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    const reply = await f.client.rpc(name, args);
    if (name === "d1_claim_remainder_submission_attempt" && reply.error === null) f.control.now = until;
    return reply;
  } };
  const tick = automaticTick(withNoRemainderAge({ ...dependencies, client, onRemainderRejection(event) { rejections.push(event); } }));
  await assertResponse(await tick(), 200, held);
  equal(writes(f), remainderWrites);
  equal(f.calls.at(-1), "d1_claim_remainder_submission_attempt");
  equal([f.counters.signer, f.counters.transport, f.counters.writes], [1, 8, remainderWrites.length]);
  equal(rejections, [{ stage: "authorization.after-claim", reason: "transaction_expired", now: until, expiresAt: null,
    observedAt: oldHeadNow, deadline: cutoff, validUntil: until, fundingStartedAt: oldHeadNow, fundingObservedAt: oldHeadNow,
    fundingExpiresAt: null, maximumAgeSeconds: null, futureToleranceSeconds: f.financial.futureToleranceSeconds, checkpointClosedAt: cutoff }]);
  await assertRemainderReadback(f, oldHeadNow, null);
  equal(postAttempts(), 0); equal(posts, []);
  await assertReconcileOnlyReplay(f, tick);
  equal(rejections.length, 1); equal(postAttempts(), 0); equal(posts, []);
});
