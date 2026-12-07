import { deepStrictEqual as eq } from "node:assert/strict";
import { StrKey } from "@stellar/stellar-sdk";
import { createAutomaticIssuanceTick } from "../../functions/d1-custody/automatic-issuance-tick.ts";
import { createAutomaticIssuanceWork } from "../../functions/d1-custody/automatic-issuance-work.ts";
import type { AutomaticIssuanceProgress as Progress } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import type { AutomaticIssuanceWork as Row } from "../../functions/d1-custody/automatic-issuance-work-port.ts";
import { Buffer } from "node:buffer";

async function caughtError(run: () => Promise<void>): Promise<Error> {
  try { await run(); }
  catch (error) {
    if (error instanceof Error) return error;
    throw new Error("expected rejection with an Error", { cause: error });
  }
  throw new Error("expected rejection, but the call fulfilled");
}
type Phase = Progress["phase"];
const phases: Phase[] = ["discovery_pending", "history_pending", "submission_acknowledged",
  "submission_unknown", "attempt_pending", "issuance_failed", "included_unobserved", "cb_observed"];
const positive = (p: Phase) => p === "included_unobserved" || p === "cb_observed";
const uuid = (i: number) => `11111111-2222-4333-8444-${String(i).padStart(12, "0")}`;
const pub = (i: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, i));
const scope = { actor: pub(1), pool: pub(2), namespace: uuid(9) };
const binding = { p_actor: scope.actor, p_pool: scope.pool, p_namespace: scope.namespace };
const select = "d1_select_issuance_observer_work", record = "d1_record_issuance_observer_progress";
const due = "2026-01-01T00:00:30+00:00";
const memo = Buffer.from(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode("vaca.d1.donation.v1\nnorth"))).toString("hex");
function initial(i: number): Row {
  return { transaction_hash: String(i).repeat(64), operation_id: String(4294971392 + i),
    incident_id: "north", memo_hash: memo, ledger: 1, confirmed_at: 1767225600,
    version: "0", due_at: due, disposition: "ready", last_phase: null, request_id: uuid(i),
    attempt_id: null, outcome: null, retired: false, cb_seen: false };
}
const hint = (r: Row) => ({ operation_id: r.operation_id, transaction_hash: r.transaction_hash,
  incident_id: r.incident_id });
const fault = new Error("reply lost");
const unavailable = "automatic_issuance_work_unavailable";
function rig(p: Phase = "included_unobserved") {
  const rows = [initial(1), initial(2)], trace: string[] = [], releases = [0, 0];
  let reads = 0;
  const c = { next: 0, stop: "", status: "selected", make: (i: number): Progress =>
    ({ phase: p, request_id: uuid(i + 1) }), pause: async (_i: number) => {} };
  const fail = (at: string) => { if (c.stop === at) throw fault; };
  const reply = (status: string, work: Row | null) => ({
    data: { kind: "d1_issuance_observer_work", revision: 1, status, work }, error: null,
  });
  const violations: unknown[] = [];
  const work = createAutomaticIssuanceWork(scope, { async rpc(name, args) {
    try {
      if (name === select) {
        eq(args, binding);
        const i = c.next, r = rows[i];
        trace.push(`select${i}`);
        if (c.status !== "selected") return reply(c.status, null);
        rows[i] = { ...r, version: String(+r.version + 1), retired: releases[i] === 1 };
        fail("select"); return reply("selected", rows[i]);
      }
      eq(name, record);
      const i = rows.findIndex(r => r.operation_id === args.p_operation_id), r = rows[i];
      const refresh = (args.p_report as { phase: string }).phase === "retry";
      const stage = refresh ? "refresh" : "record";
      trace.push(`${stage}${i}:${args.p_version}`);
      eq(args, { ...binding, p_operation_id: r.operation_id, p_version: r.version,
        p_report: refresh ? { phase: "retry", request_id: null } : { phase: p, request_id: uuid(i + 1) } });
      const seen = r.cb_seen || p === "cb_observed" && !refresh, retired = releases[i] === 1;
      const disposition = p === "issuance_failed" ? "manual_review" : retired && seen ? "complete" : "ready";
      rows[i] = { ...r, version: String(+r.version + 1), last_phase: refresh ? r.last_phase : p,
        cb_seen: seen, retired, disposition, due_at: disposition === "ready" ? due : null,
        attempt_id: ["discovery_pending", "history_pending", "submission_unknown"].includes(p) ? null : uuid(5+i),
        outcome: positive(p) ? "success" : p === "issuance_failed" ? "failed" : null };
      fail(stage); return reply("recorded", rows[i]);
    } catch (e) { if (e !== fault) violations.push(e); throw e; }
  } });
  const tick = createAutomaticIssuanceTick({ work, async scan(...args: []) {
    trace.push("scan"); eq(args, []); fail("scan"); return hint(initial(2));
  }, async process(h) {
    const i = rows.findIndex(r => r.operation_id === h.operation_id);
    trace.push(`process${i}`); eq(h, hint(rows[i])); eq(Object.isFrozen(h), true);
    fail("process"); return c.make(i);
  }, async retire(id) {
    const i = rows.findIndex(r => r.request_id === id);
    trace.push(`retire${i}`); eq(rows[i].last_phase, p); eq(rows[i].retired, false);
    eq(++releases[i], 1); await c.pause(i); fail("retire");
    return { get cb_seen() { reads++; return true; }, phase: "cb_observed" };
  } });
  return { tick, c, rows, releases, trace, clean() { eq([reads, violations], [0, []]); } };
}
const prefix = ["scan", "select0", "process0"], full = [...prefix, "record0:1", "retire0", "refresh0:2"];
for (const p of phases) Deno.test(`069 receipt chain: ${p}`, async () => {
  const h = rig(p); eq(h.tick.length, 0);
  eq(await Reflect.apply(h.tick, undefined, [{ ...hint(initial(2)), request_id: uuid(2) }]), undefined);
  eq(h.trace, positive(p) ? full : full.slice(0, 4));
  const r = h.rows[0];
  eq([r.version, r.last_phase, r.retired, r.cb_seen, h.releases],
    [positive(p) ? "3" : "2", p, positive(p), p === "cb_observed", [Number(positive(p)), 0]]);
  h.clean();
});
Deno.test("no actionable selection", async () => {
  for (const status of ["idle", "held", "selected"]) {
    const h = rig(); h.c.status = status;
    h.rows[0] = { ...h.rows[0], disposition: "unresolved", request_id: null, incident_id: null };
    eq(await h.tick(), undefined); eq(h.trace, prefix.slice(0, 2)); eq(h.releases, [0, 0]); h.clean();
  }
});
Deno.test("prior binding and own data fields, before either write", async () => {
  for (const mode of ["control", "foreign", "inherited", "getter", "extra"]) {
    const h = rig(); let reads = 0;
    const good = h.c.make(0);
    h.c.make = () => mode === "foreign" ? { ...good, request_id: uuid(2) }
      : mode === "inherited" ? Object.create(good)
      : mode === "getter" ? { ...good, get phase() { reads++; return good.phase; } }
      : mode === "extra" ? { ...good, [Symbol()]: true } : good;
    if (mode === "control") { eq(await h.tick(), undefined); eq(h.trace, full); }
    else {
      const e = await caughtError(h.tick); eq(e.message, "invalid_automatic_issuance_progress");
      eq(h.trace, prefix); eq([h.rows[0].version, h.releases], ["1", [0, 0]]);
    }
    eq(reads, 0); h.clean();
  }
});
for (const [n, stage] of ["scan","select","process","record","retire","refresh"].entries()) {
  Deno.test(`stop at ${stage}; resume only on fresh selection`, async () => {
    const h = rig(); h.c.stop = stage;
    const e = await caughtError(h.tick);
    if ([1,3,5].includes(n)) {
      eq([e.message, Reflect.get(e, "code"), Reflect.get(e, "status")], [unavailable, unavailable, 503]);
    } else eq(e === fault, true);
    const v = [0,1,1,2,2,3][n];
    eq(h.trace, full.slice(0, n+1));
    eq([h.rows[0].version, h.rows[0].cb_seen, h.releases], [String(v), false, [Number(n>=4),0]]);
    h.c.stop = "";
    eq(await h.tick(), undefined);
    eq(h.trace, [...full.slice(0,n+1), ...prefix, `record0:${v+1}`,
      ...(n>=4 ? [] : ["retire0", `refresh0:${v+2}`])]);
    eq([h.rows[0].version,h.rows[0].retired,h.rows[0].cb_seen,h.releases],
      [String(v+(n>=4 ? 2 : 3)),true,false,[1,0]]); h.clean();
  });
}
Deno.test("overlap after durable release, before its acknowledgment", async () => {
  const h = rig(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  h.c.pause = async i => { if (!i) { entered.resolve(); await resume.promise; } };
  const a = h.tick();
  await Promise.race([entered.promise, a.then(() => { throw Error("first tick stopped early"); })]);
  try {
    h.c.next = 1;
    eq(await h.tick(), undefined);
    eq(h.trace, [...full.slice(0,5),"scan","select1","process1","record1:1","retire1","refresh1:2"]);
  } finally { resume.resolve(); await a; }
  eq(h.trace, [...full.slice(0,5),"scan","select1","process1","record1:1","retire1","refresh1:2","refresh0:2"]);
  eq(h.rows.map(r => [r.request_id,r.version,r.retired,r.cb_seen]),
    [[uuid(1),"3",true,false],[uuid(2),"3",true,false]]);
  eq(h.releases,[1,1]); h.clean();
});
