import { deepStrictEqual as eq, ok, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import { createAutomaticIssuanceWork as create } from "../../functions/d1-custody/automatic-issuance-work.ts";
import type { AutomaticIssuanceWork as W, AutomaticIssuanceWorkReport as R } from "../../functions/d1-custody/automatic-issuance-work-port.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pub = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const scope = { actor: pub(12), pool: pub(17), namespace: id(4) };
const bind = { p_actor: scope.actor, p_pool: scope.pool, p_namespace: scope.namespace };
const sel = "d1_select_issuance_observer_work", rec = "d1_record_issuance_observer_progress";
const request = id(20), attempt = id(21), retry = { phase: "retry", request_id: null } as const;
const observed = { phase: "cb_observed", request_id: request } as const;
const included = { phase: "included_unobserved", request_id: request } as const;
const due = "2026-01-01T00:00:30+00:00";
const pending: W = { operation_id: String((12345n << 32n) + 4097n), ledger: 12345,
  confirmed_at: 1767225600, transaction_hash: "17".repeat(32), memo_hash: "2c".repeat(32),
  incident_id: "incident/20", request_id: request, attempt_id: attempt, last_phase: "attempt_pending",
  version: "31", due_at: due, disposition: "ready", cb_seen: false, retired: false, outcome: null };
const step = (w: W, patch: Partial<W> = {}): W => ({ ...w, version: String(BigInt(w.version) + 1n), ...patch });
const success = step(pending, { outcome: "success", last_phase: "included_unobserved" });
const history = step(success, { cb_seen: true, last_phase: "cb_observed" });
const env = (status: string, work: unknown) => ({ kind: "d1_issuance_observer_work", revision: 1, status, work });
const sqlDenied = "unauthorized_issuance_service_scope";
const err = (s: number) => (e: unknown) => {
  ok(e instanceof CustodyError);
  const c = s === 400 ? "invalid_request" : s === 403 ? sqlDenied : "automatic_issuance_work_unavailable";
  eq([e.status, e.code, e.message], [s, c, c]); return true;
};
type Reply = { data: unknown; error: { code: string; message: string } | null };
const good = (data: unknown): Reply => ({ data, error: null });
function rig() {
  const calls: unknown[] = [], expected: unknown[] = [], receivers: boolean[] = [];
  const owned = { ...scope };
  let durable: W | null = null, commits = 0, hooks = 0;
  let serve: () => Reply | Promise<Reply> = () => { throw Error("unexpected call"); };
  const client = { async rpc(name: string, args: Record<string, unknown>): Promise<Reply> {
    receivers.push(this === client); calls.push(structuredClone([name, args])); return await serve();
  } };
  const port = create(owned, client);
  Object.assign(owned, { actor: pub(24), namespace: id(99), pool: pub(25) });
  client.rpc = () => { throw Error("late lookup"); };
  function audit(state: W | null, count: number) {
    eq(calls, expected); eq(receivers, expected.map(() => true)); eq([durable, commits, hooks], [state, count, 0]);
  }
  function arm(name: string, args: Record<string, unknown>, f: typeof serve) {
    expected.push([name, args]); serve = f;
  }
  const take = async (row: W) => {
    const wire = { ...row };
    arm(sel, bind, () => { durable = { ...row }; commits++; return good(env("selected", wire)); });
    const s = await port.select(); ok(s.status === "selected"); ok(Object.isFrozen(s) && Object.isFrozen(s.work));
    wire.version = "71"; eq(s.work, row); audit(row, commits); return s.work;
  };
  function send(w: W, r: R, next: W | null, reply: typeof serve) {
    arm(rec, { ...bind, p_operation_id: w.operation_id, p_version: w.version, p_report: { ...r } }, () => {
      if (next) { durable = { ...next }; commits++; } return reply();
    });
  }
  async function accept(w: W, r: R, next: W) {
    const before = commits;
    send(w, r, next, () => good(env("recorded", { ...next })));
    const got = await port.record(w, r); eq(got, next); ok(Object.isFrozen(got)); audit(next, before + 1); return got;
  }
  return { port, take, send, accept, arm, audit, hook: () => { hooks++; throw Error("getter invoked"); } };
}
Deno.test("captured scope; inclusion, observation and retirement refresh are distinct", async () => {
  const h = rig(), a = await h.take(pending), b = await h.accept(a, included, success);
  const c = await h.accept(b, observed, history);
  const terminal = step(c, { retired: true, disposition: "complete", due_at: null });
  await h.accept(c, retry, terminal); h.audit(terminal, 4);
  const j = rig(), prior = await j.take(history);
  await j.accept(prior, retry, step(history, { attempt_id: null, outcome: null, disposition: "manual_review", due_at: null }));
});
Deno.test("instance receipts and closed data reports; local rejection leaves receipt usable", async () => {
  const h = rig(), w = await h.take(pending), other = rig(), foreign = await other.take(pending);
  for (const bad of [foreign, { ...w }, pending]) {
    await rejects(h.port.record(bad, retry), err(400)); h.audit(pending, 1); other.audit(pending, 1);
  }
  for (const r of [Object.create(retry), { ...retry, [Symbol()]: 0 }, { ...retry, request_id: request },
    Object.defineProperty({ ...retry }, "phase", { get: h.hook }),
    Object.defineProperty({ ...retry }, "request_id", { enumerable: false })]) {
    await rejects(h.port.record(w, r), err(400)); h.audit(pending, 1);
  }
  await h.accept(w, retry, step(w));
});
Deno.test("reentrant descriptor inspection and in-flight lost acknowledgement admit one writer", async () => {
  const h = rig(), w = await h.take(pending), changed = step(w);
  let inner: Promise<W> | undefined, release!: () => void;
  const gate = new Promise<void>(yes => release = yes);
  h.send(w, retry, changed, async () => { await gate; throw Error("lost commit reply"); });
  const report = new Proxy({ ...retry }, { getOwnPropertyDescriptor(t, k) {
    inner ??= h.port.record(w, retry); return Reflect.getOwnPropertyDescriptor(t, k);
  } });
  try {
    await rejects(h.port.record(w, report), err(400)); ok(inner);
    await rejects(h.port.record(w, retry), err(400)); h.audit(changed, 2);
  } finally { release(); }
  ok(inner); await rejects(inner, err(503)); await rejects(h.port.record(w, retry), err(400)); h.audit(changed, 2);
});
Deno.test("malformed selected envelopes and nested work do not invoke accessors", async () => {
  const h = rig(); await h.take(pending);
  for (const bad of [Object.create(env("selected", pending)), { ...env("selected", pending), extra: 1 },
    Object.defineProperty(env("selected", pending), "work", { get: h.hook }),
    env("selected", Object.defineProperty({ ...pending }, "outcome", { get: h.hook })),
    env("selected", { ...pending, [Symbol()]: true }), env("selected", { ...pending, ledger: 12344 })]) {
    h.arm(sel, bind, () => good(bad)); await rejects(h.port.select(), err(503)); h.audit(pending, 1);
  }
});
Deno.test("denial is exact; stale and mixed replies do not authorize a replay", async () => {
  for (const [status, data, code, message] of [
    [403, null, "42501", sqlDenied], [503, null, "40001", "issuance_observer_work_stale"],
    [503, null, "42501", "internal detail"], [503, env("recorded", success), "42501", sqlDenied],
  ] as const) {
    const h = rig(), w = await h.take(pending);
    h.send(w, included, null, () => ({ data, error: { code, message } }));
    await rejects(h.port.record(w, included), err(status)); h.audit(pending, 1);
    await rejects(h.port.record(w, included), err(400)); h.audit(pending, 1);
  }
});
Deno.test("a committed write cannot mint a receipt for a different event, version or identity", async () => {
  for (const patch of [{ operation_id: String(BigInt(pending.operation_id) + 1n) }, { version: "33" },
    { ledger: 12346, operation_id: String((12346n << 32n) + 4097n) }, { transaction_hash: "33".repeat(32) },
    { memo_hash: "44".repeat(32) }, { confirmed_at: pending.confirmed_at + 1 }, { incident_id: "incident/21" },
    { request_id: id(77) }, { attempt_id: id(78) }]) {
    const h = rig(), w = await h.take(pending), bad = { ...success, ...patch };
    h.send(w, included, success, () => good(env("recorded", bad)));
    await rejects(h.port.record(w, included), err(503)); h.audit(success, 2);
    await rejects(h.port.record(w, included), err(400)); await rejects(h.port.record(bad, retry), err(400));
    h.audit(success, 2);
  }
});
Deno.test("069 cannot acknowledge included_unobserved with attempt-only evidence", async () => {
  const control = rig(); await control.accept(await control.take(pending), included, success);
  const h = rig(), w = await h.take(pending);
  h.send(w, included, success, () => good(env("recorded", step(w))));
  await rejects(h.port.record(w, included), err(503)); h.audit(success, 2);
});
