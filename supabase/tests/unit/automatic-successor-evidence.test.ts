import { deepStrictEqual as equal, notStrictEqual, ok, rejects, throws } from "node:assert/strict";
import { createAutomaticSuccessorEvidence as create } from "../../functions/d1-custody/automatic-successor-evidence.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { call, dto, entry, key, ledger, scope, server, token } from "../fixtures/automatic-successor-evidence.ts";

const deniedCode = "unauthorized_issuance_service_scope";
const error = (status: number, code: string) => (e: unknown) => {
  ok(e instanceof CustodyError); equal([e.status, e.code, e.message], [status, code, code]);
  return true;
};
const invalid = error(400, "invalid_request"), unavailable = error(503, "automatic_successor_evidence_unavailable");
const open = (h: ReturnType<typeof server>) => create(h.scope, h.client);
const observed = (count: number) => ({ calls: Array.from({ length: count }, () => call), hooks: 0, writes: 0 });
const get = <T extends object>(value: T, field: PropertyKey, trap: () => never) =>
  Object.defineProperty(value, field, { enumerable: true, get: trap });
function frozenCopy(actual: unknown, source: unknown) {
  if (actual === null || typeof actual !== "object") return;
  ok(source !== null && typeof source === "object");
  ok(Object.isFrozen(actual)); notStrictEqual(actual, source);
  for (const field of Object.keys(actual)) {
    frozenCopy(Reflect.get(actual, field), Reflect.get(source, field));
  }
}
async function rejectDtos(values: unknown[]) {
  const h = server(), read = open(h);
  let count = 0;
  for (const data of values) {
    h.reply = () => ({ data, error: null });
    await rejects(read, unavailable); equal(h.snapshot(), observed(++count));
  }
}

Deno.test("reads empty evidence and prior rotated actors with both canonical preparation assets", async () => {
  const prior = entry(), next = entry(1);
  const native = { ...next, actor: scope.actor, allocation: { ...next.allocation, asset: { type: "native" } },
    retirement: { ...next.retirement, ...ledger(24, 920) } };
  for (const data of [dto(), dto(prior, native)]) {
    const h = server(data), result = await open(h)();
    equal(result, data); frozenCopy(result, data); equal(h.snapshot(), observed(1));
  }
});

Deno.test("captures scope, one transport method lookup and receiver; returns only a detached read", async () => {
  const data = dto(entry()), want = structuredClone(data), h = server(data), rpc = h.client.rpc;
  let lookups = 0;
  Object.defineProperty(h.client, "rpc", { configurable: true, get() { lookups++; return rpc; } });
  const read = open(h);
  equal(typeof read, "function"); equal(read.length, 0); equal(Object.keys(read), []);
  for (const operation of ["process", "sign", "write", "record", "rpc", "submit", "claim"]) {
    equal(Reflect.get(read, operation), undefined);
  }
  Object.assign(h.scope, { actor: key(6), pool: key(7), namespace: "changed", request_id: "changed" });
  Object.defineProperty(h.client, "rpc", { value: h.trap });
  await rejects(() => Reflect.apply(read, null, [undefined]), invalid);
  equal(h.snapshot(), observed(0));
  const result = await read();
  data.anchor.hash = "changed"; data.entries[0].allocation.asset.code = "changed"; data.entries.pop();
  equal(result, want);
  h.reply = () => ({ data: want, error: null });
  equal(await read(), want); equal(h.snapshot(), observed(2)); equal(lookups, 1);
});

Deno.test("rejects invalid factory scope before using the transport capability", () => {
  const h = server(), { request_id: _omit, ...missing } = h.scope;
  const polluted = { ...scope, ["__proto__"]: { actor: key(7) } };
  const values = [null, [], missing, Object.create(scope), polluted, { ...scope, [Symbol()]: 0 },
    ...[{ actor: "bad" }, { actor: scope.pool }, { pool: "bad" }, { namespace: "bad" }, { request_id: "bad" },
      { toJSON: h.trap }].map(p => ({ ...scope, ...p })), get({ ...scope }, "actor", h.trap),
    Object.defineProperty({ ...scope }, "pool", { enumerable: false })];
  get(h.client, "rpc", h.trap);
  for (const value of values) {
    throws(() => create(value as typeof scope, h.client), invalid); equal(h.snapshot(), observed(0));
  }
});

Deno.test("rejects open shapes, forged binding, and invalid history/count bounds", async () => {
  const data = dto(entry());
  const { evidence_hash: _omit, ...missing } = data;
  await rejectDtos([null, missing, Object.create(data), { ...data, [Symbol()]: null },
    ...[{ kind: "other" }, { revision: "1" }, { revision: 2 }, { network: "MAINNET" }, { namespace: scope.request_id },
      { actor: key(8) }, { pool: key(8) }, { request_id: scope.namespace }, { evidence_hash: "F".repeat(64) },
      { entry_count: 0 }, { entry_count: 1001 }, { entries: [] }, { entries: Array(1) }, { entries: {} },
      { anchor: { ...data.anchor, extra: 1 } }, { anchor: ledger(4294967296, 920) }, { anchor: ledger(0, 920) },
      { anchor: ledger(24, Number.MAX_SAFE_INTEGER + 1) }, { anchor: ledger(24, -1) }].map(p => ({ ...data, ...p })),
    ...[{ first_ledger: 25 }, { first_ledger: 0 }, { extra: true }, { record_count: -1 }, { record_count: 0 },
      { record_count: 1001 }, { page_count: 0.5 }, { cursor: "01" }, { cursor: 0 },
      { cursor: "18446744073709551616" }, { cursor: token(18) }, { cursor: token(25) },
      { cursor: token(22, 1, 1) }, { cursor: token(21) }].map(p => ({ ...data, history: { ...data.history, ...p } }))]);
});

Deno.test("rejects invalid prior identities, decimal/assets, and incoherent inclusion/retirement", async () => {
  const prior = entry();
  const bad = [
    { ...prior, actor: "bad" }, { ...prior, request_id: scope.request_id }, { ...prior, extra: "private" },
    ...[{ beneficiary: "bad" }, { deadline: "1000" }, { deadline: -1 }, { deadline: 1.5 },
      ...[0, "0", "01", "-1", "1e2", "1.0000000", "9223372036854775808"].map(amount_stroops => ({ amount_stroops })),
      ...[{ type: "native", issuer: key(4) }, { type: "issued", issuer: "bad", code: "X" }, { type: "credit" },
        { ...prior.allocation.asset, code: "A-1" }].map(asset => ({ asset }))].map(p => ({ ...prior, allocation: { ...prior.allocation, ...p } })),
    ...["0", "01", "9223372036854775808"].map(future_refund_fee_stroops => ({ ...prior, future_refund_fee_stroops })),
    ...["0", token(18, 1, 1), token(23, 1, 1), token(20)].map(operation_id => ({ ...prior, payment: { ...prior.payment, operation_id } })),
    ...[{ transaction_hash: "bad" }, { envelope_hash: "bad" }, { outcome_hash: "bad" }, { attempt_id: "bad" },
      { claimable_balance_id: "00000001" + "a".repeat(64) }, { claimable_balance_id: "a".repeat(64) },
      { sequence: "0" }, { sequence: "9223372036854775808" }].map(p => ({ ...prior, issuance: { ...prior.issuance, ...p } })),
    { ...prior, inclusion: ledger(19, 900) }, { ...prior, inclusion: ledger(22, 911) },
    ...[ledger(22, 910), ledger(25, 910), ledger(23, 921), ledger(24, 921), { ...ledger(24, 920), hash: "a".repeat(64) },
      { last_modified_ledger: 21 }, { last_modified_ledger: 24 }, { account_sequence: "9007199254740992" }]
      .map(p => ({ ...prior, retirement: { ...prior.retirement, ...p } })),
  ];
  await rejectDtos(bad.map(p => dto(p)));
});

Deno.test("numeric payment order is strict; issuance, request and attempt identities are unique", async () => {
  const a = entry(0, 20), b = entry(1, 21);
  await rejectDtos([dto(b, a), dto(a, { ...b, request_id: a.request_id }),
    dto(a, { ...b, payment: { ...b.payment, operation_id: a.payment.operation_id } }),
    ...["transaction_hash", "sequence", "attempt_id", "claimable_balance_id"].map(field => {
      const k = field as keyof typeof a.issuance;
      return dto(a, { ...b, issuance: { ...b.issuance, [k]: a.issuance[k] } });
    })]);
  const acrossDecimalWidth = dto(entry(0, 2), entry(1, 3));
  acrossDecimalWidth.history.first_ledger = 2;
  const h = server(acrossDecimalWidth);
  equal(await open(h)(), acrossDecimalWidth); equal(h.snapshot(), observed(1));
});

Deno.test("rejects accessor, toJSON, prototype and noncanonical array inputs without firing hooks", async () => {
  const h = server(), read = open(h), prior = entry(), data = dto(prior);
  const bad = [get({ error: null, data }, "data", h.trap), get({ data, error: null }, "error", h.trap),
    ...[get({ ...data }, "actor", h.trap), get({ ...data }, "toJSON", h.trap), { ...data, toJSON: h.trap },
      { ...data, ["__proto__"]: { request_id: scope.request_id } }, { ...data, entries: get([prior], 0, h.trap) },
      { ...data, entries: Object.assign([prior], { toJSON: h.trap }) },
      dto({ ...prior, allocation: get({ ...prior.allocation }, "asset", h.trap) }),
      dto({ ...prior, allocation: { ...prior.allocation, asset: get({ ...prior.allocation.asset }, "type", h.trap) } }),
      dto({ ...prior, retirement: Object.create(prior.retirement) })].map(data => ({ data, error: null })),
    { data: null, error: get({ code: "42501", message: deniedCode }, "code", h.trap) }];
  for (let i = 0; i < bad.length; i++) {
    h.reply = () => bad[i]; await rejects(read, unavailable); equal(h.snapshot(), observed(i + 1));
  }
});

Deno.test("recognizes only exact scope denial; all other transport failures are sanitized without retries", async () => {
  const h = server(), read = open(h);
  const denial = { code: "42501", message: deniedCode, details: "private" };
  h.reply = () => ({ data: null, error: denial });
  await rejects(read, error(403, deniedCode)); equal(h.snapshot(), observed(1));
  const failures = [() => ({ data: dto(), error: denial }), () => ({ data: null, error: { ...denial, message: "private" } }),
    () => ({ data: null, error: { ...denial, code: 42501 } }), () => ({ data: null, error: { ...denial, code: "22023" } }),
    () => { throw new CustodyError(deniedCode, 403); }, () => Promise.reject(new Error("private lost acknowledgement")),
    () => null, () => ({ data: dto() })];
  for (let i = 0; i < failures.length; i++) {
    h.reply = failures[i]; await rejects(read, unavailable); equal(h.snapshot(), observed(i + 2));
  }
});

Deno.test("enforces the full 1 MiB serialized byte budget independently of the count limit", async () => {
  const data = dto(...Array.from({ length: 1000 }, (_, i) => entry(i)));
  data.history.record_count = 1000;
  data.history.page_count = 11;
  ok(new TextEncoder().encode(JSON.stringify(data)).length > 1048576);
  await rejectDtos([data]);
});
