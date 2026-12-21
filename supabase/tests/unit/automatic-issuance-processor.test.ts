import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { createAutomaticIssuanceProcessor } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import { createAutomaticIssuanceTick } from "../../functions/d1-custody/automatic-issuance-tick.ts";
import { fixture, request_id } from "../fixtures/automatic-issuance-processor.ts";
import { automaticFixture, seedLegacyAttempt } from "../fixtures/automatic-issuance-journals.ts";

type H = ReturnType<typeof fixture>;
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

Deno.test("one bounded tick covers both journals and submits only once", async () => {
  const h = automaticFixture();
  const process = createAutomaticIssuanceProcessor(h.dependencies);
  const reports: string[] = [];
  const tick = createAutomaticIssuanceTick({
    async scan() {},
    work: {
      async select() {
        return { status: "selected", work: { ...h.hint, memo_hash: "a".repeat(64), confirmed_at: 1795930400, ledger: 10,
          request_id: reports.length ? h.request_id : null, disposition: "ready", version: "1", retired: false,
          due_at: null, last_phase: null, attempt_id: null, outcome: null, cb_seen: false } } as const;
      },
      async record(work, progress) { reports.push(progress.phase); return work; },
    },
    process,
    async retire() { throw Error("unexpected retirement"); },
  });
  await h.withCreationFetch(tick);
  equal(reports, ["submission_acknowledged"]);
  equal(h.mutations, ["admission", discovery, discovery, history, ...pendingWrites, persist, automaticSign, automaticClaim]);
  equal(sensitiveEffects(h), [1, 1, 1, 1]);
  await tick();
  equal(reports, ["submission_acknowledged", "attempt_pending"]);
  equal(sensitiveEffects(h), [1, 1, 1, 1]);
});

Deno.test("continuation checks the budget again after history and never repeats a lost write", async () => {
  const h = automaticFixture();
  let checks = 0;
  const run = createAutomaticIssuanceProcessor(h.dependencies);
  phase(await run(h.hint, () => ++checks === 1), "history_pending", h.request_id);
  equal(checks, 2);
  equal(h.mutations, ["admission", discovery, discovery, history]);
  equal(sensitiveEffects(h), [0, 0, 0, 0]);

  const lost = automaticFixture(), rpc = lost.dependencies.client.rpc;
  lost.dependencies.client.rpc = async (name, args) => {
    const result = await rpc(name, args);
    if (args.p_operation === discovery) throw Error("lost receipt");
    return result;
  };
  await rejects(createAutomaticIssuanceProcessor(lost.dependencies)(lost.hint, () => true), { status: 503 });
  equal(lost.mutations, ["admission", discovery]);
  equal(count(lost, "income"), 1);
  equal(sensitiveEffects(lost), [0, 0, 0, 0]);
});

Deno.test("scope denial drains the in-flight sibling but prevents any further RPC", async () => {
  const h = automaticFixture(), rpc = h.dependencies.client.rpc;
  const inventory: string[] = [];
  let drained = false;
  h.dependencies.client.rpc = async (name, args) => {
    const op = String(args.p_operation);
    if (h.mutations.includes(hold) && (inventory.length || op === "d1_load_transaction_history_state")) {
      inventory.push(op);
      if (op === "d1_load_transaction_history_state") {
        return { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };
      }
      if (op === "d1_load_discovery_state") {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        const result = await rpc(name, args);
        drained = true;
        return result;
      }
    }
    return await rpc(name, args);
  };
  const run = createAutomaticIssuanceProcessor(h.dependencies);
  await reachCapturedFinancialGate(h, run);
  await error(run(h.hint), "unauthorized_issuance_service_scope", 403);
  ok(drained);
  equal(inventory, ["d1_load_transaction_history_state", "d1_load_discovery_state"]);
  equal(h.mutations, pendingWrites);
  equal(sensitiveEffects(h), [0, 0, 0, 0]);
  equal(h.winner(), null);
});

Deno.test("persisted history and credit inventory reads overlap before signing", async () => {
  const h = automaticFixture();
  const rpc = h.dependencies.client.rpc;
  let creditStarted = false, overlap: boolean | undefined;
  h.dependencies.client.rpc = async (name, args) => {
    // The credit reader starts by loading discovery, before reading its credit inventory.
    if (args.p_operation === "d1_load_discovery_state" && h.mutations.includes(hold)) creditStarted = true;
    if (args.p_operation === "d1_load_transaction_history_state" && h.mutations.includes(hold)) {
      await Promise.resolve();
      overlap ??= creditStarted;
    }
    return await rpc(name, args);
  };
  const run = createAutomaticIssuanceProcessor(h.dependencies);
  await reachCapturedFinancialGate(h, run);
  phase(await h.withCreationFetch(() => run(h.hint)), "submission_acknowledged", h.request_id);
  ok(overlap);
  equal(sensitiveEffects(h), [1, 1, 1, 1]);
});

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
