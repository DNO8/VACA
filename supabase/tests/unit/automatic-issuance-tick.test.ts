import { deepStrictEqual as equal, notStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { createAutomaticIssuanceTick } from "../../functions/d1-custody/automatic-issuance-tick.ts";
import { fixture, foreign, hint, progress, request, retry, selected, type Stage } from "../fixtures/automatic-issuance-tick.ts";

const throughRecord = ["scan", "select", "process", "record"] as const;
const full = [...throughRecord, "retire", "refresh"] as const;
const phases = ["discovery_pending", "history_pending", "submission_acknowledged", "submission_unknown",
  "attempt_pending", "issuance_failed", "included_unobserved", "cb_observed"] as const;

for (const phase of phases) {
  Deno.test(`tick records ${phase} before any retirement`, async () => {
    const selection = selected({ request_id: request });
    const h = fixture(selection), tick = createAutomaticIssuanceTick(h.ports);
    const result = progress(phase);
    h.state.result = result;
    const included = phase === "included_unobserved" || phase === "cb_observed";
    h.hooks.record = () => equal(h.trace, throughRecord);
    h.hooks.retire = () => equal(h.reports.map(r => r.report), [result]);
    equal(tick.length, 0);
    equal(await tick(), undefined);
    equal(h.trace, included ? full : throughRecord);
    equal(h.notifications, [hint(selection.work)]);
    equal(h.retirements, included ? [request] : []);
    equal(h.reports.map(r => r.report), included ? [result, retry] : [result]);
    strictEqual(h.reports[0].input, selection.work);
    notStrictEqual(h.reports[0].report, result);
    equal(Object.isFrozen(h.notifications[0]), true);
    equal(h.reports.every(({ report }) => Object.isFrozen(report)), true);
    if (included) {
      strictEqual(h.reports[1].input, h.reports[0].receipt);
      equal(h.reports.map(r => r.input.version), ["1", "2"]);
    }
  });
}

Deno.test("tick scans then selects even when there is no actionable work", async () => {
  for (const selection of [{ status: "idle", work: null }, { status: "held", work: null },
    ...(["unresolved", "ambiguous", "manual_review", "expired_unprepared", "complete"] as const)
      .map(disposition => selected({ disposition, incident_id: null }))] as const) {
    const h = fixture(selection);
    equal(await createAutomaticIssuanceTick(h.ports)(), undefined);
    equal([h.trace, h.notifications, h.reports, h.retirements], [["scan", "select"], [], [], []]);
  }
});

Deno.test("only the recorded retirement fact can skip retirement; historical CB is not a result", async () => {
  for (const [retired, seen] of [[false, false], [false, true], [true, true]]) {
    const h = fixture(selected({ request_id: request, attempt_id: foreign, outcome: "success", cb_seen: seen,
      last_phase: seen ? "cb_observed" : "included_unobserved" }));
    h.state.revise = work => ({ ...work, retired });
    let read = 0;
    h.state.retirementResult = { retired: true, get cb_seen() { read++; return true; } };
    equal(await createAutomaticIssuanceTick(h.ports)(), undefined);
    equal(h.trace, retired ? throughRecord : full);
    equal(h.reports.at(-1)?.receipt.retired, retired);
    equal(h.reports.at(-1)?.receipt.cb_seen, seen);
    equal([h.retirements, read], [retired ? [] : [request], 0]);
  }
});

for (const [i, stage] of full.entries()) {
  Deno.test(`tick stops at the original ${stage} error (no compensation or replay)`, async () => {
    const h = fixture(), error = Object.assign(new Error(stage), { status: i % 2 ? 403 : 503 });
    h.hooks[stage] = () => { throw error; };
    await rejects(createAutomaticIssuanceTick(h.ports)(), actual => actual === error);
    equal(h.trace, full.slice(0, i + 1));
    equal(h.notifications.length, Number(i >= 2));
    equal(h.reports.map(r => r.report), i === 5 ? [progress(), retry] : i >= 3 ? [progress()] : []);
    equal(h.retirements, i >= 4 ? [request] : []);
  });
}

Deno.test("a lost write acknowledgment is resumed from a fresh selection on the next tick", async () => {
  const h = fixture(), tick = createAutomaticIssuanceTick(h.ports);
  const lost = new Error("lost response after write");
  h.hooks.record = () => { throw lost; };
  await rejects(tick(), actual => actual === lost);
  equal(h.trace, throughRecord);
  const [{ receipt: persisted }] = h.reports;
  const next = selected({ ...persisted, version: "3", retired: true, outcome: "success" });
  h.selections.push(next);
  delete h.hooks.record;
  equal(await tick(), undefined);
  equal(h.trace, [...throughRecord, ...throughRecord]);
  strictEqual(h.reports[1].input, next.work);
  notStrictEqual(h.reports[1].input, persisted);
  equal([h.reports.map(r => r.input.version), h.retirements], [["1", "3"], []]);
});

Deno.test("tick captures receivers before awaits, ignores caller input, and snapshots hint and report", async () => {
  const pick = selected({ request_id: request }), h = fixture(pick);
  const result = progress(), expectedHint = hint(pick.work);
  h.state.result = result;
  const tick = createAutomaticIssuanceTick(h.ports);
  const never = () => { throw Error("rebound or caller capability ran"); };
  const pending = (tick as (body: unknown) => Promise<void>)({ process: never, ...hint(selected().work) });
  Object.assign(h.ports.work, { select: never, record: never });
  Object.assign(h.ports, { scan: never, work: {}, process: never, retire: never });
  h.hooks.process = async () => {
    await Promise.resolve();
    Object.assign(pick.work, { transaction_hash: "e".repeat(64), operation_id: "9", incident_id: "other", request_id: foreign });
  };
  h.hooks.record = async () => {
    await Promise.resolve();
    Object.assign(result, { phase: "issuance_failed", request_id: foreign });
  };
  equal(await pending, undefined);
  equal([h.trace, h.notifications, h.reports.map(r => r.report), h.retirements],
    [full, [expectedHint], [progress(), retry], [request]]);
});

Deno.test("malformed actionable hints stop before the processor without invoking accessors", async () => {
  let read = 0;
  const accessor = selected();
  Object.defineProperty(accessor.work, "incident_id", { get() { read++; return "incident"; } });
  for (const selection of [selected({ incident_id: null }), selected({ transaction_hash: "not-a-hash" }),
    selected({ operation_id: "01" }), selected({ operation_id: "18446744073709551616" }),
    selected({ request_id: "bad" }), accessor]) {
    const h = fixture(selection);
    await rejects(createAutomaticIssuanceTick(h.ports)(), { message: "invalid_automatic_issuance_work" });
    equal([h.trace, h.notifications, h.reports, h.retirements, read], [["scan", "select"], [], [], [], 0]);
  }
});

Deno.test("foreign or malformed progress stops before either write or retirement, without invoking getters", async () => {
  let read = 0;
  for (const result of [null, [], progress("cb_observed", foreign), { ...progress(), request_id: "not-uuid" },
    { ...progress(), phase: "retry" }, { ...progress(), proof: true }, { ...progress(), [Symbol()]: true },
    Object.create(progress()), { ...progress(), get request_id() { read++; return request; } },
    { ...progress(), get phase() { read++; return "cb_observed"; } }]) {
    const h = fixture(selected({ request_id: request }));
    h.state.result = result;
    await rejects(createAutomaticIssuanceTick(h.ports)(), { message: "invalid_automatic_issuance_progress" });
    equal([h.trace, h.notifications.length, h.reports, h.retirements, read],
      [["scan", "select", "process"], 1, [], [], 0]);
  }
});

Deno.test("a malformed recorded retirement flag cannot authorize a retirement", async () => {
  const h = fixture();
  let read = 0;
  h.state.revise = work => ({ ...work, get retired() { read++; return false; } });
  await rejects(createAutomaticIssuanceTick(h.ports)(), { message: "invalid_automatic_issuance_work" });
  equal([h.trace, h.reports.length, h.retirements, read], [throughRecord, 1, [], 0]);
});

Deno.test("interleaved ticks use their own progression and freshly recorded receipt", async () => {
  const a = selected({ request_id: request }), b = selected({ request_id: foreign, operation_id: "4294967298", version: "9" });
  const h = fixture(a), tick = createAutomaticIssuanceTick(h.ports);
  h.selections.push(b);
  const aEntered = Promise.withResolvers<void>(), releaseA = Promise.withResolvers<void>();
  const bEntered = Promise.withResolvers<void>(), releaseB = Promise.withResolvers<void>();
  const wait = async (entered: Promise<void>, invocation: Promise<void>) => await Promise.race([entered,
    invocation.then(() => { throw Error("tick ended before the expected boundary"); })]);
  h.hooks.process = () => { aEntered.resolve(); return releaseA.promise; };
  const first = tick();
  await wait(aEntered.promise, first);
  delete h.hooks.process;
  h.state.result = progress("cb_observed", foreign);
  h.hooks.record = () => { bEntered.resolve(); return releaseB.promise; };
  const second = tick();
  await wait(bEntered.promise, second);
  delete h.hooks.record;
  releaseA.resolve();
  equal(await first, undefined);
  equal(h.trace, ["scan", "select", "process", ...throughRecord, "record", "retire", "refresh"]);
  equal(h.retirements, [request]);
  releaseB.resolve();
  equal(await second, undefined);
  equal(h.trace, ["scan", "select", "process", ...throughRecord, "record", "retire", "refresh", "retire", "refresh"]);
  equal(h.notifications, [hint(a.work), hint(b.work)]);
  equal(h.retirements, [request, foreign]);
  equal(h.reports.map(r => [r.input.version, r.report]),
    [["9", progress("cb_observed", foreign)], ["1", progress()], ["2", retry], ["10", retry]]);
  strictEqual(h.reports[2].input, h.reports[1].receipt);
  strictEqual(h.reports[3].input, h.reports[0].receipt);
});
