import { deepStrictEqual as equal, notStrictEqual, ok as assert, rejects, throws } from "node:assert/strict";
import { createAutomaticIssuanceWork as create } from "../../functions/d1-custody/automatic-issuance-work.ts";
import type { AutomaticIssuanceWork, AutomaticIssuanceWorkPort } from "../../functions/d1-custody/automatic-issuance-work-port.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { binding, due, envelope, included, next, ok, ready, recordCall, request, retry, seen, select, server } from "../fixtures/automatic-issuance-work.ts";

const error = (status: number, code: string) => (e: unknown) => {
  assert(e instanceof CustodyError); equal([e.status, e.code, e.message], [status, code, code]);
  return true;
};
const invalid = error(400, "invalid_request"), unavailable = error(503, "automatic_issuance_work_unavailable");
const deniedCode = "unauthorized_issuance_service_scope";
const open = (h: ReturnType<typeof server>): AutomaticIssuanceWorkPort => create(h.scope, h.client);
async function selected(port: AutomaticIssuanceWorkPort) {
  const selection = await port.select(); assert(selection.status === "selected"); return selection.work;
}
const get = <T extends object>(value: T, key: string, trap: () => never) =>
  Object.defineProperty(value, key, { enumerable: true, get: trap });

Deno.test("idle/held and detached selections; exact record, next receipt and retry refresh", async () => {
  for (const status of ["idle", "held"]) {
    const h = server(null, status), selection = await open(h).select();
    equal(selection, { status, work: null }); assert(Object.isFrozen(selection)); equal(h.calls, [[select, binding]]);
  }
  const h = server(), port = open(h), dto = { ...ready };
  h.reply = () => ok(envelope("selected", dto));
  const selection = await port.select(); equal(selection, { status: "selected", work: ready });
  assert(selection.status === "selected" && Object.isFrozen(selection) && Object.isFrozen(selection.work));
  const first = selection.work; notStrictEqual(first, dto); dto.version = "1"; equal(first.version, ready.version);
  const progress = Object.freeze({ phase: "submission_unknown", request_id: request } as const);
  const unknown = { request_id: request, last_phase: "submission_unknown" } as const;
  h.reply = ok; h.progress = unknown;
  const second = await port.record(first, progress); equal(second, next(ready, unknown)); assert(Object.isFrozen(second));
  h.progress = {}; equal(await port.record(second, retry), next(second));
  equal(h.snapshot(), { calls: [[select, binding], recordCall(first, progress), recordCall(second)],
    stored: next(second), writes: 2, hooks: 0 });
});

Deno.test("validated scope and bound receiver captured once; method arity before I/O", async () => {
  const h = server(), baseline = h.snapshot();
  for (const patch of [{ actor: "bad" }, { actor: h.scope.pool }, { namespace: "bad" }, { pool: "bad" }]) {
    throws(() => create({ ...h.scope, ...patch }, h.client), unavailable);
  }
  throws(() => create(get({ ...h.scope }, "actor", h.trap), h.client), unavailable);
  const port = open(h);
  Object.assign(h.scope, { actor: "ignored", namespace: "ignored", pool: "ignored" }); h.client.rpc = h.trap;
  await rejects(() => Reflect.apply(port.select, null, [undefined]), invalid); equal(h.snapshot(), baseline);
  equal(await selected(port), ready); equal(h.calls, [[select, binding]]);
});

Deno.test("foreign, forged and cloned work or open/unsafe reports never touch I/O or consume a receipt", async () => {
  const h = server(), port = open(h), work = await selected(port), foreign = await selected(open(h));
  const original = h.snapshot();
  for (const bad of [ready, { ...work }, foreign, get({}, "operation_id", h.trap), null]) {
    await rejects(() => Reflect.apply(port.record, null, [bad, retry]), invalid); equal(h.snapshot(), original);
  }
  for (const bad of [null, [], { phase: "retry" }, { ...retry, actor: h.scope.actor }, { ...retry, request_id: request },
    { phase: "unknown", request_id: null }, { phase: "pre_admission_expired", request_id: request },
    { phase: "cb_observed", request_id: null }, { phase: "history_pending", request_id: "bad" },
    { ...retry, toJSON: h.trap }, { ...retry, [Symbol()]: null }, Object.create(retry),
    get({ ...retry }, "phase", h.trap), Object.defineProperty({ ...retry }, "request_id", { enumerable: false })]) {
    await rejects(() => Reflect.apply(port.record, null, [work, bad]), invalid); equal(h.snapshot(), original);
  }
  await rejects(() => Reflect.apply(port.record, null, [work, retry, undefined]), invalid);
  await rejects(() => Reflect.apply(port.record, null, [work]), invalid); equal(h.snapshot(), original);
  await port.record(work, retry); const after = h.snapshot();
  await rejects(() => port.record(work, retry), invalid); equal(h.snapshot(), after);
});

Deno.test("consumes before transport; lost commit acknowledgement cannot replay even concurrently", async () => {
  const h = server(), port = open(h), work = await selected(port);
  h.reply = () => { throw new CustodyError(deniedCode, 403); };
  const pending = port.record(work, retry);
  await Promise.all([rejects(pending, unavailable), rejects(() => port.record(work, retry), invalid)]);
  equal(h.snapshot(), { calls: [[select, binding], recordCall(work)], stored: next(work), writes: 1, hooks: 0 });
});

Deno.test("rejects malformed receipts before minting work, without invoking property hooks", async () => {
  const h = server(), port = open(h);
  const { memo_hash: _removed, ...incomplete } = ready;
  const edits: Record<string, unknown>[] = [incomplete, ...[
    { operation_id: "18446744073709551616" }, { operation_id: "01" }, { ledger: 4294967296 }, { ledger: 1 },
    { confirmed_at: 253402300800 }, { confirmed_at: 0.5 }, { memo_hash: "A".repeat(64) }, { transaction_hash: "bad" },
    { incident_id: 7 }, { version: "0" }, { version: "01" }, { version: 1 }, { version: "9223372036854775808" },
    { due_at: null }, { due_at: "2023-02-29T00:00:00Z" }, { due_at: "2024-02-29T24:00:00Z" },
    { due_at: "2024-02-29T00:00:00+00:60" }, { due_at: "2024-02-29T00:00:00.1234567Z" },
    { due_at: "2024-02-29 00:00:00Z" }, { disposition: "complete" }, { disposition: "other" },
    { request_id: "bad" }, { attempt_id: request }, { outcome: "unknown" }, { retired: true }, { cb_seen: "false" },
    { last_phase: "retry" }, { last_phase: "cb_observed" }, { extra: 1 }, { toJSON: h.trap },
  ].map(p => ({ ...ready, ...p })), Object.create(ready), get({ ...ready }, "memo_hash", h.trap),
    Object.defineProperty({ ...ready }, "ledger", { enumerable: false })];
  const root = envelope("selected", ready);
  for (const bad of [null, root.work, { ...root, kind: "other" }, { ...root, revision: "1" }, { ...root, revision: 2 },
    { ...root, extra: 1 }, { ...root, [Symbol()]: 1 }, get({ ...root }, "work", h.trap),
    envelope("recorded", ready), envelope("held", ready), envelope("idle", ready), envelope("selected"),
    ...edits.map(w => envelope("selected", w))]) {
    h.reply = () => ok(bad); await rejects(() => port.select(), unavailable);
    await rejects(() => Reflect.apply(port.record, null, [ready, retry]), invalid);
  }
  equal(h.snapshot(), { calls: Array.from({ length: edits.length + 12 }, () => [select, binding]), stored: ready, writes: 0, hooks: 0 });
});

Deno.test("only exact SQL denials escape sanitization; stale, invalid envelopes and throws do not retry", async () => {
  for (const [reply, check] of [
    [() => ({ data: null, error: { code: "42501", message: deniedCode, details: "private" } }), error(403, deniedCode)],
    [() => ({ data: null, error: { code: "42501", message: "private" } }), unavailable],
    [() => ({ data: null, error: { code: "40001", message: "issuance_observer_work_stale" } }), unavailable],
    [() => ({ data: envelope("idle"), error: { code: "42501", message: deniedCode } }), unavailable],
    [() => { throw new Error("private"); }, unavailable],
  ] as const) {
    const h = server(), port = open(h); h.reply = reply; await rejects(() => port.select(), check);
    equal(h.snapshot(), { calls: [[select, binding]], stored: ready, writes: 0, hooks: 0 });
  }
});

Deno.test("records correlate next decimal version, all event fields and bound identities", async () => {
  const initial = { ...ready, ...included };
  for (const patch of [{ version: ready.version }, { version: "9007199254740995" }, { operation_id: "18446744073709551614" },
    { ledger: 1, operation_id: "4294967297" }, { transaction_hash: "c".repeat(64) }, { memo_hash: "d".repeat(64) },
    { confirmed_at: 1 }, { incident_id: null }, { incident_id: "different" }, { request_id: null, attempt_id: null, outcome: null },
    { request_id: included.attempt_id }, { attempt_id: included.request_id }, { outcome: null }, { last_phase: "attempt_pending" }]) {
    const h = server(initial), port = open(h), work = await selected(port), bad = next(initial, patch as Partial<AutomaticIssuanceWork>);
    h.reply = () => ok(envelope("recorded", bad)); await rejects(() => port.record(work, retry), unavailable);
    await rejects(() => port.record(work, retry), invalid); await rejects(() => port.record(bad, retry), invalid);
    equal(h.snapshot(), { calls: [[select, binding], recordCall(work)], stored: next(initial), writes: 1, hooks: 0 });
  }
});

Deno.test("canonical inclusion, positive CB and canonical retirement are distinct; conflict is not availability", async () => {
  const raw: AutomaticIssuanceWork = { ...ready, incident_id: null, disposition: "unresolved" };
  const h = server(raw), port = open(h), work = await selected(port);
  h.progress = { ...included, incident_id: ready.incident_id, disposition: "ready" };
  const includedWork = await port.record(work, retry); equal(includedWork, next(raw, h.progress));
  const report = { request_id: request, phase: "cb_observed" } as const;
  h.progress = seen;
  const positive = await port.record(includedWork, report); equal(positive, next(includedWork, seen));
  h.progress = { retired: true, due_at: null, disposition: "complete" };
  equal(await port.record(positive, retry), next(positive, h.progress));
  equal(h.calls, [[select, binding], recordCall(work), recordCall(includedWork, report), recordCall(positive)]);
  const conflict = server(positive), p = open(conflict), prior = await selected(p);
  conflict.progress = { attempt_id: null, outcome: null, due_at: null, disposition: "manual_review" };
  equal(await p.record(prior, retry), next(positive, conflict.progress));
  for (const patch of [{ ...included, ...seen, due_at: null, disposition: "complete" },
    { ...included, retired: true, due_at: null, disposition: "complete" }, { ...seen }]) {
    const s = server(), p = open(s), w = await selected(p);
    s.reply = () => ok(envelope("recorded", { ...next(ready), ...patch, due_at: "due_at" in patch ? patch.due_at : due }));
    await rejects(() => p.record(w, report), unavailable); equal(s.calls, [[select, binding], recordCall(w, report)]);
  }
});
