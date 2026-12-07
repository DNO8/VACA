import { readRemainderSigningJournal, signAndSaveAuthorizedRemainder } from "../../functions/d1-custody/remainder-authorized-signer.ts";
import { ensureRemainderCandidate } from "../../functions/d1-custody/remainder-candidate-journal.ts";
import { createRemainderExecutor } from "../../functions/d1-custody/remainder-execution.ts";
import { observeAndSaveRemainderFinancialEvidence } from "../../functions/d1-custody/remainder-financial-observation.ts";
import { observeCurrentRemainderFunding } from "../../functions/d1-custody/remainder-funding-observation.ts";
import { observeRemainderLifecycle } from "../../functions/d1-custody/remainder-lifecycle-observation.ts";
import { observeSavedRemainderOutcome, readRemainderSubmissionState } from "../../functions/d1-custody/remainder-outcome-observation.ts";
import { submitRemainder } from "../../functions/d1-custody/remainder-submission.ts";
import { automaticFixture, cutoff, equal, pool, scope } from "../fixtures/automatic-refund.ts";
import { construction, effects, executionOptions, expectCustodyFailure, explicitNull, fundingOptions, futureHeadSource,
  historicalNullableClient, lookupArgs, olderThanThirty, record, remainderEvidenceFixture, signerOptions, validUntil } from "../fixtures/remainder-no-age-evidence.ts";

const fundingUnavailable = "remainder_funding_observation_unavailable";
const submissionUnavailable = "remainder_submission_unavailable";
const outcomeUnavailable = "remainder_outcome_observation_unavailable";

Deno.test("S34 funding accepts a checkpoint older than 30 seconds only with explicit null", async () => {
  const f = await remainderEvidenceFixture();
  f.control.now = olderThanThirty;
  const before = await f.stored(), counts = effects(f), accountReads = f.counters.account;
  await expectCustodyFailure(() => observeCurrentRemainderFunding(f.client, scope, fundingOptions(f, 30)), fundingUnavailable);
  const observed = await observeCurrentRemainderFunding(f.client, scope, fundingOptions(f));
  explicitNull(record(observed), "maximumAgeSeconds");
  explicitNull(record(observed), "expiresAt");
  equal(observed.accounting.history.state.checkpoint?.closed_at, cutoff);
  equal(observed.startedAt, olderThanThirty);
  equal(observed.observedAt, olderThanThirty);
  equal(observed.selected.remainingProtectedPrincipalStroops, "90000000");
  equal([observed.executionAuthority, observed.settlementAuthority], [false, false]);
  equal(f.counters.account >= accountReads + 6, true);
  equal(effects(f), counts);
  equal(await f.stored(), before);
});

Deno.test("S34 old checkpoint builds, saves, signs and submits once with exact null readback and inert replay", async () => {
  const f = await remainderEvidenceFixture();
  f.control.now = olderThanThirty;
  const start = effects(f), funding = fundingOptions(f), options = signerOptions(f, funding), { now } = funding;
  const candidate = await ensureRemainderCandidate(f.client, scope, { ...construction, funding });
  equal(candidate.valid_until, String(validUntil));
  equal(Date.parse(candidate.deadline) / 1000, cutoff);
  equal(candidate.remaining_stroops, "90000000");
  const financial = await observeAndSaveRemainderFinancialEvidence(f.client, scope, funding);
  equal(financial.snapshot.candidate, candidate);
  equal(financial.snapshot.observedAt, olderThanThirty);
  explicitNull(record(financial.snapshot), "expiresAt");
  explicitNull(record(financial.snapshot.funding), "expiresAt");
  explicitNull(record(financial.snapshot.funding), "maximumAgeSeconds");
  const { data, error } = await f.client.rpc("d1_load_remainder_financial_observation", { ...lookupArgs, p_snapshot_hash: financial.snapshot_hash });
  equal(error, null);
  equal(record(data).snapshot_hash, financial.snapshot_hash);
  equal(record(data).observation, financial);
  const signed = await signAndSaveAuthorizedRemainder(f.client, scope, options);
  equal(signed.financial_snapshot_hash, financial.snapshot_hash);
  const submitted = await submitRemainder(f.client, scope, options, f.fetcher);
  if (!submitted.invoked) throw Error("expected the first submission to invoke the transport");
  equal(submitted.value, { kind: "d1_remainder_submission_response", revision: 2, verification: "unverified",
    transactionHash: candidate.transaction_hash });
  explicitNull(record(submitted.attempt), "expires_at");
  equal(submitted.attempt.claimed_at, olderThanThirty);
  equal(submitted.attempt.snapshot_hash, financial.snapshot_hash);
  equal(submitted.attempt.signing_nonce, signed.signing_nonce);
  equal(submitted.attempt.envelope_sha256, signed.envelope_sha256);
  const state = await readRemainderSubmissionState(f.client, scope, { now });
  equal(state.attempt, submitted.attempt);
  equal(state.submissionEvidence, financial);
  equal(state.journal.transaction, signed);
  equal(f.calls.filter(n => n === "d1_claim_remainder_signing" || n === "d1_claim_remainder_submission_attempt"),
    ["d1_claim_remainder_signing", "d1_claim_remainder_submission_attempt"]);
  equal(effects(f), { writes: start.writes + 7, signer: start.signer + 1, transport: start.transport + 1 });
  const before = await f.stored(), counts = { ...f.counters };
  equal(await submitRemainder(f.client, scope, options, f.fetcher), { kind: "d1_remainder_submission_authorization",
    revision: 2, invoked: false, attempt: submitted.attempt });
  const execute = createRemainderExecutor(executionOptions(f));
  const pending = await execute(scope, "refund_remainder");
  if (pending.kind !== "state") throw Error(JSON.stringify(pending));
  equal([pending.state.state, pending.state.verification, pending.state.reason], ["pending", "unverified", null]);
  f.control.now = validUntil - 1;
  equal((await observeRemainderLifecycle(f.client, scope, { now })).response, pending.state);
  f.control.now = validUntil;
  const expired = await observeRemainderLifecycle(f.client, scope, { now });
  equal([expired.response.state, expired.response.reason], ["unknown", "outcome_unresolved"]);
  equal(f.counters, counts);
  equal(await f.stored(), before);
});

Deno.test("S34 historical null membership supports included outcome after the transaction window", async () => {
  const f = await remainderEvidenceFixture(), funding = fundingOptions(f, f.financial.maximumAgeSeconds), { now } = funding;
  const candidate = await ensureRemainderCandidate(f.client, scope, { ...construction, funding });
  const submitted = await submitRemainder(f.client, scope, signerOptions(f, funding), f.fetcher);
  if (!submitted.invoked) throw Error("expected fixture submission");
  await f.ingestPosted();
  f.control.now = validUntil + 1;
  const before = await f.stored(), counts = { ...f.counters };
  const client = historicalNullableClient(f);
  const outcome = await observeSavedRemainderOutcome(client, scope, { now });
  if (!outcome || !outcome.submissionState.attempt || !outcome.submissionState.submissionEvidence) throw Error("expected historical inclusion");
  explicitNull(record(outcome.submissionState.attempt), "expires_at");
  explicitNull(record(outcome.submissionState.submissionEvidence.snapshot), "expiresAt");
  equal(outcome.submissionState.attempt.snapshot_hash, submitted.attempt.snapshot_hash);
  equal(outcome.outcome.transactionHash, candidate.transaction_hash);
  equal(outcome.outcome.envelopeSha256, submitted.attempt.envelope_sha256);
  equal([outcome.outcome.outcome, outcome.outcome.donorRefundedPrincipalStroops], ["success", "90000000"]);
  equal([outcome.executionAuthority, outcome.settlementAuthority], [false, false]);
  equal(f.counters, counts);
  equal(await f.stored(), before);
});

Deno.test("S34 historical readers reject mixed, missing, string-null, malformed and misbound expiry evidence", async () => {
  const f = await remainderEvidenceFixture(), finiteOptions = fundingOptions(f, f.financial.maximumAgeSeconds);
  await ensureRemainderCandidate(f.client, scope, { ...construction, funding: finiteOptions });
  const seeded = await submitRemainder(f.client, scope, signerOptions(f, finiteOptions), f.fetcher);
  if (!seeded.invoked) throw Error("expected fixture submission");
  const before = await f.stored(), counts = { ...f.counters }, { now } = finiteOptions;
  const denial = async (alter: NonNullable<Parameters<typeof historicalNullableClient>[1]>) => {
    const client = historicalNullableClient(f, alter);
    await expectCustodyFailure(() => readRemainderSubmissionState(client, scope, { now }), outcomeUnavailable);
    await expectCustodyFailure(() => submitRemainder(client, scope, signerOptions(f), f.fetcher), submissionUnavailable);
    equal(f.counters, counts);
    equal(await f.stored(), before);
  };
  const omit = Symbol("omit");
  for (const field of ["maximumAgeSeconds", "fundingExpiresAt", "snapshotExpiresAt", "attemptExpiresAt"] as const) {
    const age = field === "maximumAgeSeconds";
    for (const value of [omit, "null", age ? 30 : cutoff + 30, age ? -1 : 0.5]) {
      await denial((name, data) => {
        const attempt = field === "attemptExpiresAt";
        if (name !== (attempt ? "d1_load_remainder_submission_attempt" : "d1_load_remainder_financial_observation")) return;
        const body = record(attempt ? data.attempt : record(data.observation).snapshot);
        const target = age || field === "fundingExpiresAt" ? record(body.funding) : body;
        const key = age ? "maximumAgeSeconds" : attempt ? "expires_at" : "expiresAt";
        if (value === omit) delete target[key];
        else target[key] = value;
      });
    }
  }
  await denial((name, data) => {
    if (name === "d1_load_remainder_financial_observation") record(data.observation).authorized_by = pool;
  });
  const futureAttempt = historicalNullableClient(f, (name, data) => {
    if (name === "d1_load_remainder_submission_attempt") record(data.attempt).claimed_at = cutoff + 1;
  });
  await expectCustodyFailure(() => readRemainderSubmissionState(futureAttempt, scope, { now }), outcomeUnavailable);
  // The signing journal references the financial snapshot even without reading an attempt.
  const malformedSigningMember = historicalNullableClient(f, (name, data) => {
    if (name === "d1_load_remainder_financial_observation") record(record(record(data.observation).snapshot).funding).expiresAt = "null";
  });
  await expectCustodyFailure(() => readRemainderSigningJournal(malformedSigningMember, scope, { now }), "remainder_signing_unavailable");
  equal(f.counters, counts);
  equal(await f.stored(), before);
});

Deno.test("S34 no-age funding still enforces the two-second future tolerance", async () => {
  const f = await remainderEvidenceFixture(), source = await futureHeadSource(f, 3);
  const before = await f.stored(), counts = effects(f), accountReads = f.counters.account;
  await expectCustodyFailure(() => observeCurrentRemainderFunding(f.client, scope, fundingOptions(f, null, source)), fundingUnavailable);
  equal(f.counters.account > accountReads, true);
  f.control.now = cutoff + 1;
  const allowed = await observeCurrentRemainderFunding(f.client, scope, fundingOptions(f, null, source));
  equal(allowed.accounting.history.state.checkpoint?.closed_at, cutoff + 3);
  equal(allowed.observedAt, cutoff + 1);
  explicitNull(record(allowed), "expiresAt");
  equal(effects(f), counts);
  equal(await f.stored(), before);
});

Deno.test("S34 no-age execution preserves cutoff and expired transaction rejection without effects", async () => {
  const early = await automaticFixture();
  early.control.now = cutoff - 1;
  const earlyBefore = await early.stored(), earlyCounts = { ...early.counters };
  const notDue = await createRemainderExecutor(executionOptions(early))(scope, "refund_remainder");
  if (notDue.kind !== "state") throw Error(JSON.stringify(notDue));
  equal([notDue.state.state, notDue.state.reason, notDue.state.refund], ["not_due", "deadline_not_reached", null]);
  equal(early.counters, earlyCounts);
  equal(await early.stored(), earlyBefore);

  const f = await remainderEvidenceFixture();
  await ensureRemainderCandidate(f.client, scope, { ...construction, funding: fundingOptions(f, f.financial.maximumAgeSeconds) });
  f.control.now = validUntil;
  const before = await f.stored(), counts = effects(f);
  await expectCustodyFailure(() => submitRemainder(f.client, scope, signerOptions(f), f.fetcher), submissionUnavailable);
  equal(effects(f), counts);
  equal(await f.stored(), before);
});

Deno.test("S34 no-age financial save still rereads account binding and authorization after awaits", async () => {
  const f = await remainderEvidenceFixture();
  await ensureRemainderCandidate(f.client, scope, { ...construction, funding: fundingOptions(f, f.financial.maximumAgeSeconds) });
  f.control.now = olderThanThirty;
  const before = await f.stored(), counts = effects(f);
  let reads = 0;
  const changed = fundingOptions(f, null, { async readAccountAtCheckpoint(context) {
    const original = await f.source.readAccountAtCheckpoint(context);
    return ++reads === 3 ? { ...original, sequence: "4" } : original;
  } });
  await expectCustodyFailure(() => observeAndSaveRemainderFinancialEvidence(f.client, scope, changed), "remainder_financial_observation_unavailable");
  equal(reads, 3);
  equal(effects(f), counts);
  equal(await f.stored(), before);

  let providerReturned = false;
  const revoked = fundingOptions(f, null, { async readAccountAtCheckpoint(context) {
    const result = await f.source.readAccountAtCheckpoint(context);
    providerReturned = true;
    return result;
  } });
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    if (providerReturned && name === "d1_load_unsigned_transaction")
      return { data: null, error: { code: "42501", message: "unauthorized_admin_wallet" } };
    return await f.client.rpc(name, args);
  } };
  await expectCustodyFailure(() => observeAndSaveRemainderFinancialEvidence(client, scope, revoked), "unauthorized_admin_wallet", 403);
  equal(providerReturned, true);
  equal(effects(f), counts);
  equal(await f.stored(), before);
});

Deno.test("S34 expiry while awaiting a null 046 claim keeps ownership but prevents POST", async () => {
  const f = await remainderEvidenceFixture();
  f.control.now = olderThanThirty;
  const funding = fundingOptions(f), config = signerOptions(f, funding);
  await ensureRemainderCandidate(f.client, scope, { ...construction, funding });
  const signed = await signAndSaveAuthorizedRemainder(f.client, scope, config);
  const start = effects(f), events: unknown[] = [];
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    const reply = await f.client.rpc(name, args);
    if (name === "d1_claim_remainder_submission_attempt") f.control.now = validUntil;
    return reply;
  } };
  await expectCustodyFailure(() => submitRemainder(client, scope, config, f.fetcher, event => { events.push(event); }), submissionUnavailable);
  equal(events.length, 1);
  const rejection = record(events[0]);
  equal([rejection.stage, rejection.reason, rejection.now, rejection.validUntil],
    ["authorization.after-claim", "transaction_expired", validUntil, validUntil]);
  explicitNull(rejection, "expiresAt");
  equal(effects(f), { writes: start.writes + 2, signer: start.signer, transport: start.transport });
  const state = await readRemainderSubmissionState(f.client, scope, { now: funding.now });
  if (!state.attempt) throw Error("expected retained ownership after 046 ACK");
  equal(state.journal.transaction, signed);
  equal(state.attempt.claimed_at, olderThanThirty);
  explicitNull(record(state.attempt), "expires_at");
  const before = await f.stored(), counts = { ...f.counters };
  equal(await submitRemainder(f.client, scope, config, f.fetcher), { kind: "d1_remainder_submission_authorization",
    revision: 2, invoked: false, attempt: state.attempt });
  equal(f.counters, counts);
  equal(await f.stored(), before);
});

Deno.test("S34 a finite saved attempt retains its original expiry and read-only lifecycle behavior", async () => {
  const f = await remainderEvidenceFixture(), funding = fundingOptions(f, f.financial.maximumAgeSeconds), { now } = funding;
  await ensureRemainderCandidate(f.client, scope, { ...construction, funding });
  const submitted = await submitRemainder(f.client, scope, signerOptions(f, funding), f.fetcher);
  if (!submitted.invoked) throw Error("expected fixture submission");
  const expiry = cutoff + f.financial.maximumAgeSeconds;
  equal(submitted.attempt.expires_at, expiry);
  const before = await f.stored(), counts = { ...f.counters };
  f.control.now = expiry - 1;
  equal((await observeRemainderLifecycle(f.client, scope, { now })).response.state, "pending");
  f.control.now = expiry;
  const lifecycle = await observeRemainderLifecycle(f.client, scope, { now });
  equal([lifecycle.response.state, lifecycle.response.reason], ["unknown", "outcome_unresolved"]);
  equal((await readRemainderSubmissionState(f.client, scope, { now })).attempt, submitted.attempt);
  equal(f.counters, counts);
  equal(await f.stored(), before);
});
