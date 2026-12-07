import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import { createAutomaticSuccessorEvidence as create } from "../../functions/d1-custody/automatic-successor-evidence.ts";

const key = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const hex = (n: number) => n.toString(16).padStart(64, "0");
const id = (n: number) => `bcaf9000-4000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const scope = { actor: key(1), pool: key(2), namespace: id(1), request_id: id(2) };
const args = { p_actor: scope.actor, p_pool: scope.pool, p_namespace: scope.namespace, p_request_id: scope.request_id };
const rpcName = "d1_load_automatic_successor_evidence";
const denied = "unauthorized_issuance_service_scope";
const down = "automatic_successor_evidence_unavailable";
const max = "9223372036854775807";
const token = (ledger: number, tx = 1, op = 0) =>
  ((BigInt(ledger) << 32n) + (BigInt(tx) << 12n) + BigInt(op)).toString();
const point = (l: number) => ({ sequence: l, hash: hex(80000 + l), closedAt: 100000 + 5 * l });
const old = key(3), beneficiary = key(4), issuer = key(5);
function entry(n: number) {
  const l = 10 + n * 3;
  const asset = n % 2 ? { type: "issued", code: "USD", issuer } : { type: "native" };
  return {
    actor: old, request_id: id(100 + n),
    payment: { transaction_hash: hex(10000 + n), operation_id: token(l, 2, 1) },
    allocation: { asset, beneficiary, amount_stroops: n ? "9007199254740993" : "10000007",
      deadline: point(l).closedAt + 300 },
    issuance: { transaction_hash: hex(20000 + n), envelope_hash: hex(30000 + n),
      sequence: String(100 + n), attempt_id: id(2000 + n), outcome_hash: hex(40000 + n),
      claimable_balance_id: "00000000" + hex(50000 + n) },
    inclusion: point(l + 1),
    retirement: { ...point(l + 2), account_sequence: String(100 + n), last_modified_ledger: l + 1 },
    future_refund_fee_stroops: n ? "307" : "101",
  };
}
function dto(n = 2) {
  const entries = Array.from({ length: n }, (_, i) => entry(i));
  const last = n ? entries[n - 1].inclusion.sequence : 10;
  return { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET", ...scope,
    anchor: point(last + 2), entries, entry_count: n, evidence_hash: hex(777),
    history: { first_ledger: 9, page_count: 1 + Math.ceil(2 * n / 100),
      record_count: 2 * n, cursor: n ? token(last) : "0" } };
}
type Client = Parameters<typeof create>[1];
type Reply = Awaited<ReturnType<Client["rpc"]>>;
function port(answer: () => unknown) {
  const calls: { receiver: unknown; name: string; params: unknown }[] = [];
  const client = { rpc(name: string, params: Record<string, unknown>): Promise<Reply> {
    calls.push({ receiver: this, name, params: structuredClone(params) });
    return Promise.resolve(answer() as Reply);
  } };
  return { client, calls, once() {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].receiver, client);
    assert.equal(calls[0].name, rpcName);
    assert.deepEqual(calls[0].params, args);
  } };
}
const success = (data: unknown) => ({ data, error: null });
const err = (status: number, code: string) => ({ status, code, message: code });
async function rejectReply(reply: unknown, status = 503, code = down) {
  const p = port(() => reply);
  await assert.rejects(create(scope, p.client), err(status, code));
  p.once();
}
function frozen(v: unknown) {
  if (v === null || typeof v !== "object") return;
  assert.ok(Object.isFrozen(v));
  Object.values(v).forEach(frozen);
}

Deno.test("empty and rotated history: captured receiver, four identities, original values", async () => {
  for (const n of [0, 2]) {
    const raw = dto(n);
    if (n) raw.entries[1].retirement.account_sequence = "109";
    const expected = structuredClone(raw), owner = { ...scope }, p = port(() => success(raw));
    const read = create(owner, p.client);
    Object.assign(owner, { actor: key(6), pool: key(7), namespace: id(8), request_id: id(9) });
    p.client.rpc = () => { throw Error("replacement dependency called"); };
    const result = await read();
    p.once();
    frozen(result);
    if (n) {
      raw.entries[1].allocation.deadline++;
      raw.entries[1].future_refund_fee_stroops = "1";
      raw.entries.reverse();
    }
    raw.anchor.hash = hex(0);
    assert.deepEqual(result, expected);
    assert.notEqual(result.entries, raw.entries);
  }
});

Deno.test("invalid factory inputs and explicit read arguments never reach RPC", async () => {
  const p = port(() => success(dto()));
  let hits = 0;
  for (const s of [{ ...scope, actor: scope.pool }, { ...scope, pool: "G" },
    { ...scope, request_id: scope.request_id.toUpperCase() }, { ...scope, namespace: "" },
    { ...scope, payload: {} }, Object.defineProperty({ ...scope }, "actor", { get() { hits++; return old; } })]) {
    assert.throws(() => create(s, p.client), err(400, "invalid_request"));
  }
  const read = create(scope, p.client);
  for (const supplied of [[undefined], [{}], [scope, {}]]) {
    await assert.rejects(() => Reflect.apply(read, undefined, supplied), err(400, "invalid_request"));
  }
  assert.equal(hits, 0);
  assert.equal(p.calls.length, 0);
});

Deno.test("only returned exact denial maps to 403; throws and malformed replies are sanitized", async () => {
  const error = { code: "42501", message: denied };
  await rejectReply({ data: null, error }, 403, denied);
  const p = port(() => { throw error; });
  await assert.rejects(create(scope, p.client), err(503, down));
  p.once();
  for (const reply of [null, { data: dto(), error }, { data: null, error: { ...error, code: "22023" } },
    { data: null, error: { ...error, message: denied + "!" } }, { data: null, error: null }]) {
    await rejectReply(reply);
  }
});

Deno.test("descriptor checks do not execute DTO, array, envelope or error hooks", async () => {
  let hits = 0;
  const trap = { enumerable: true, configurable: true, get() { hits++; throw Error("hook"); } };
  const a = dto(), b = dto(), c = dto(), d = dto();
  Object.defineProperty(a.entries[0].allocation, "deadline", trap);
  Object.defineProperty(b.entries, "0", trap);
  Object.defineProperty(c.entries[1], "toJSON", trap);
  Object.defineProperty(d.history, Symbol("hidden"), trap);
  for (const reply of [success(a), success(b), success(c), success(d),
    Object.defineProperty(success(dto()), "data", trap),
    { data: null, error: Object.defineProperty({ code: "42501" }, "message", trap) }]) {
    await rejectReply(reply);
  }
  assert.equal(hits, 0);
});

Deno.test("strict evidence fields, identities, bounds, ordering and retirement", async () => {
  type D = ReturnType<typeof dto>;
  const cases: ((d: D) => unknown)[] = [
    d => d.actor = old, d => d.pool = old, d => d.namespace = id(40), d => d.request_id = id(41),
    d => d.network = "PUBLIC", d => d.kind += "_page", d => d.revision++,
    d => Reflect.deleteProperty(d, "evidence_hash"), d => d.evidence_hash = "F".repeat(64),
    d => Object.assign(d, { next_cursor: null }), d => Object.assign(d.entries[0].allocation.asset, { code: "" }),
    d => d.entry_count--, d => d.entry_count = 1001, d => d.history.record_count = 1001,
    d => d.history.record_count = 1, d => d.history.page_count = -1, d => d.entries.reverse(),
    d => Reflect.deleteProperty(d.entries, "0"), d => d.entries[0].request_id = scope.request_id,
    d => d.entries[1].request_id = d.entries[0].request_id,
    d => d.entries[1].payment.operation_id = d.entries[0].payment.operation_id,
    ...(["transaction_hash", "sequence", "attempt_id", "claimable_balance_id"] as const).map(k =>
      (d: D) => d.entries[1].issuance[k] = d.entries[0].issuance[k]),
    d => d.entries[0].issuance.claimable_balance_id = hex(9), d => d.entries[0].issuance.sequence = "0",
    d => d.entries[0].issuance.envelope_hash = "x".repeat(64), d => d.entries[0].actor = "",
    d => d.entries[0].allocation.amount_stroops = "9223372036854775808",
    d => d.entries[0].allocation.amount_stroops = "0", d => d.entries[0].future_refund_fee_stroops = "01",
    d => d.entries[0].future_refund_fee_stroops = "0", d => d.entries[0].allocation.deadline = 1.5,
    d => d.anchor.sequence = 4294967296, d => d.anchor.closedAt = 2 ** 53,
    d => d.history.first_ledger = 0, d => d.history.cursor = "18446744073709551616",
    d => d.history.cursor = token(14, 1, 1), d => d.entries[0].payment.operation_id = token(10),
    d => d.entries[0].payment.operation_id = token(8, 1, 1),
    d => d.entries[0].retirement.sequence = d.entries[0].inclusion.sequence,
    d => d.entries[0].retirement.last_modified_ledger = 10, d => d.entries[0].retirement.account_sequence = "99",
    d => Object.assign(d.entries[1].retirement, d.anchor, { hash: hex(999) }),
  ];
  for (const mutate of cases) {
    const d = dto();
    mutate(d);
    await rejectReply(success(d));
  }
});

Deno.test("complete-history contradictions are unavailable, not empty or usable evidence", async () => {
  const cases = [dto(0), dto(0), dto(0), dto(0), dto(1)];
  cases[0].history.cursor = token(10);
  cases[1].history.record_count = 1;
  cases[2].history.page_count = 0;
  Object.assign(cases[3].history, { cursor: token(10), record_count: 101, page_count: 1 });
  cases[4].entries[0].payment.operation_id = token(cases[4].entries[0].inclusion.sequence, 2, 1);
  const names = ["nonzero empty cursor", "zero populated cursor", "zero complete pages",
    "101 records in one page", "payment beyond final transaction cursor"];
  const accepted: string[] = [];
  for (const [i, d] of cases.entries()) {
    const p = port(() => success(d));
    try { await create(scope, p.client)(); accepted.push(names[i]); }
    catch (e) { assert.throws(() => { throw e; }, err(503, down)); }
    p.once();
  }
  assert.deepEqual(accepted, []);
});

Deno.test("inclusive scalar and record bounds; oversized complete result never truncated", async () => {
  const d = dto(1);
  d.entries[0].allocation.amount_stroops = max;
  d.entries[0].issuance.sequence = d.entries[0].retirement.account_sequence = max;
  d.anchor.sequence = 4294967295;
  Object.assign(d.history, { record_count: 1000, page_count: 11, cursor: token(4294967295, 1048575) });
  const p = port(() => success(d));
  assert.deepEqual(await create(scope, p.client)(), d);
  p.once();
  const big = dto(1000);
  Object.assign(big.history, { record_count: 1000, page_count: 11 });
  assert.equal(big.entry_count, 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 1048576);
  await rejectReply(success(big));
});
