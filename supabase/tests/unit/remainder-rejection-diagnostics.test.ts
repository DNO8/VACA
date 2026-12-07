import { createRefundAutomaticPage } from "../../functions/d1-custody/refund-automatic-page.ts";
import { automaticFixture, equal } from "../fixtures/automatic-refund.ts";

const MODE = { ABSENT: "absent", RECORD: "record", THROW: "throw" } as const;
type Mode = typeof MODE[keyof typeof MODE];
const FAULT = { NONE: "none", READBACK_EXPIRY: "readback-expiry", ACK: "ack", CLAIM_EXPIRY: "claim-expiry", POST: "post" } as const;
type Fault = typeof FAULT[keyof typeof FAULT];
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("record required");
  return value as Record<string, unknown>;
}
async function run(mode: Mode, fault: Fault, rejectClock = 0) {
  const f = await automaticFixture(false, true);
  f.control.saveRemainderCandidate = true; f.control.executeRemainder = true; f.calls.length = 0;
  let clocks = 0, claimClock = 0, posts = 0, expiry = 0, saved = false, journalReads = 0;
  const events: unknown[] = [];
  let receiverWasUndefined = true;
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    if (name === "d1_claim_remainder_submission_attempt") claimClock = clocks;
    const reply = await f.client.rpc(name, args);
    if (name === "d1_record_remainder_financial_observation" && reply.error === null)
      expiry = Number(record(record(reply.data).snapshot).expiresAt);
    if (name === "d1_record_signed_remainder" && reply.error === null) {
      saved = true;
      if (fault === FAULT.ACK) return { ...reply, data: { ...record(reply.data), envelope_sha256: "0".repeat(64) } };
    }
    if (saved && name === "d1_load_remainder_signing_journal" && ++journalReads === 2 && fault === FAULT.READBACK_EXPIRY)
      f.control.now = expiry;
    return reply;
  } };
  const fetcher: typeof fetch = (input, init) => {
    const method = init && Object.getOwnPropertyDescriptor(init, "method");
    if (method && "value" in method && method.value === "POST") {
      posts++;
      if (fault === FAULT.POST) return Promise.resolve(new Response(null, { status: 503 }));
    }
    return f.fetcher(input, init);
  };
  const now = () => {
    clocks++;
    if (fault === FAULT.CLAIM_EXPIRY && clocks === rejectClock) f.control.now = expiry;
    return f.control.now;
  };
  const observer = function (this: unknown, event: unknown) {
    receiverWasUndefined &&= this === undefined;
    equal(Object.isFrozen(event), true); events.push(structuredClone(event));
    if (mode === MODE.THROW) throw Error("observer failure must not replace the business outcome");
  };
  const dependencies = { ...f.pageDependencies, client, now, fetcher,
    ...(mode === MODE.ABSENT ? {} : { onRemainderRejection: fault === FAULT.POST ? (event: unknown) => observer.call(undefined, event) : observer }) };
  const result = await createRefundAutomaticPage(dependencies)(null, 2);
  return { result, clocks, claimClock, posts, expiry, events, receiverWasUndefined, calls: [...f.calls], counters: { ...f.counters } };
}
function comparable(result: Awaited<ReturnType<typeof run>>) {
  const { events: _events, ...rest } = result; return rest;
}
function noSubmission(result: Awaited<ReturnType<typeof run>>) {
  equal(result.posts, 0); equal(result.calls.includes("d1_claim_remainder_submission_attempt"), false);
  equal(result.calls.filter(n => n === "d1_record_signed_remainder").length, 1);
}
Deno.test("rejection diagnostics: post-save readback expiry is exact and observer failures are inert", async () => {
  const absent = await run(MODE.ABSENT, FAULT.READBACK_EXPIRY); noSubmission(absent);
  for (const mode of [MODE.RECORD, MODE.THROW]) {
    const current = await run(mode, FAULT.READBACK_EXPIRY); equal(comparable(current), comparable(absent));
    equal(current.events.length, 1); const event = record(current.events[0]);
    equal(event.stage, "signer.post-save-readback"); equal(event.reason, "financial_expired");
    equal(event.now, current.expiry); equal(event.expiresAt, current.expiry);
  }
});
Deno.test("rejection diagnostics: malformed signed acknowledgement reports no invented clock or extra reads", async () => {
  const absent = await run(MODE.ABSENT, FAULT.ACK); noSubmission(absent);
  equal(absent.calls.at(-1), "d1_record_signed_remainder");
  for (const mode of [MODE.RECORD, MODE.THROW]) {
    const current = await run(mode, FAULT.ACK); equal(comparable(current), comparable(absent));
    equal(current.events, [{ stage: "signer.post-save-ack", reason: "acknowledgement_mismatch" }]);
  }
});
Deno.test("rejection diagnostics: final pre-046 expiry preserves clock count and never claims or posts", async () => {
  const successful = await run(MODE.ABSENT, FAULT.NONE);
  equal(successful.posts, 1); equal(successful.claimClock > 0, true);
  const absent = await run(MODE.ABSENT, FAULT.CLAIM_EXPIRY, successful.claimClock); noSubmission(absent);
  for (const mode of [MODE.RECORD, MODE.THROW]) {
    const current = await run(mode, FAULT.CLAIM_EXPIRY, successful.claimClock);
    equal(comparable(current), comparable(absent)); equal(current.events.length, 1);
    const event = record(current.events[0]); equal(event.stage, "authorization.before-claim");
    equal(event.reason, "financial_expired"); equal(event.now, current.expiry); equal(event.expiresAt, current.expiry);
  }
});
Deno.test("rejection diagnostics: successful existing page behavior is identical with every observer mode", async () => {
  const absent = await run(MODE.ABSENT, FAULT.NONE);
  equal(absent.posts, 1); equal(absent.calls.filter(n => n === "d1_claim_remainder_submission_attempt").length, 1);
  for (const mode of [MODE.RECORD, MODE.THROW]) {
    const current = await run(mode, FAULT.NONE); equal(comparable(current), comparable(absent)); equal(current.events, []);
  }
});
Deno.test("rejection diagnostics: failed POST retains ownership but is not an authorization rejection", async () => {
  const absent = await run(MODE.ABSENT, FAULT.POST);
  equal(absent.posts, 1); equal(absent.calls.filter(n => n === "d1_claim_remainder_submission_attempt").length, 1);
  for (const mode of [MODE.RECORD, MODE.THROW]) {
    const current = await run(mode, FAULT.POST);
    equal(comparable(current), comparable(absent)); equal(current.events, []);
  }
});
