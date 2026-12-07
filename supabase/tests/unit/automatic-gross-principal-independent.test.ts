// Independent probe (cb-t34): gross-principal derivation.
// Keys are derived inline; no repository fixture files are used.
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { deriveGrossPrincipalByAsset } from "../../functions/d1-custody/automatic-gross-principal.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const MAX = 9223372036854775807n;
const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_gross_principal_unavailable"]);
  return true;
};
const issued = (code: string, issuer: string) => ({ type: "issued", code, issuer });
const pay = (asset: object, amount: string) => ({ asset, amountStroops: amount });
const record = (n: number, payment: object, outcome: "success" | "failed" = "success") => ({
  network: "TESTNET", transactionHash: "a".repeat(63) + String(n % 10), source: key(7),
  sequence: String(100 + n), feePayer: key(7), feeChargedStroops: "100", feeBidStroops: "100",
  outcome, ledger: 903, ledgerHash: "f".repeat(64), closedAt: 1000,
  pagingToken: String((903n << 32n) + BigInt(n * 4096)),
  envelopeXdr: "AQID", resultXdr: "AAAA", operationTypes: [1],
  poolOperationSourceIndices: [0],
  raw: { transaction: { payment: { ...payment, to: key(2) } } },
  context: { pool: key(2), firstLedger: 900, checkpoint: null },
});
const bytewise = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Threat (b): asset codes differing ONLY in case are distinct keys, aggregated
// once each and ordered bytewise, native first.
test("codes differing only in case aggregate separately and order bytewise", () => {
  const rows = deriveGrossPrincipalByAsset([
    record(1, pay(issued("abc", key(5)), "100")),
    record(2, pay({ type: "native" }, "50")),
    record(3, pay(issued("ABC", key(5)), "7")),
    record(4, pay(issued("AbC", key(5)), "11")),
    record(5, pay(issued("abC", key(5)), "5")),
    record(6, pay(issued("abc", key(5)), "200")),
    record(7, pay(issued("AbC", key(5)), "13")),
  ], []);
  equal(rows, [
    { asset: { type: "native" }, stroops: "50" },
    { asset: { type: "issued", code: "ABC", issuer: key(5) }, stroops: "7" },
    { asset: { type: "issued", code: "AbC", issuer: key(5) }, stroops: "24" },
    { asset: { type: "issued", code: "abC", issuer: key(5) }, stroops: "5" },
    { asset: { type: "issued", code: "abc", issuer: key(5) }, stroops: "300" },
  ]);
  equal(rows.length, 5);
});

// Threat (b) second half: the issuer participates in the key, ordered after the code.
test("equal codes with different issuers order bytewise by issuer", () => {
  const entries = [
    { code: "USD", issuer: key(5), amount: "1" },
    { code: "EUR", issuer: key(6), amount: "2" },
    { code: "USD", issuer: key(6), amount: "3" },
    { code: "USD", issuer: key(1), amount: "4" },
    { code: "EUR", issuer: key(1), amount: "5" },
    { code: "EUR", issuer: key(6), amount: "6" },
  ];
  const rows = deriveGrossPrincipalByAsset(
    entries.map((e, i) => record(i + 1, pay(issued(e.code, e.issuer), e.amount))), []);
  const totals = new Map<string, { code: string; issuer: string; amount: bigint }>();
  for (const e of entries) {
    const mapKey = e.code + ":" + e.issuer;
    const prior = totals.get(mapKey);
    totals.set(mapKey, { code: e.code, issuer: e.issuer,
      amount: (prior?.amount ?? 0n) + BigInt(e.amount) });
  }
  const expected = [...totals.entries()]
    .sort(([a], [b]) => bytewise(a, b))
    .map(([, v]) => ({ asset: issued(v.code, v.issuer), stroops: String(v.amount) }));
  equal(rows, expected);
  equal(rows.map((r) => r.asset.type === "issued" ? r.asset.code : "native"), ["EUR", "EUR", "USD", "USD", "USD"]);
});

// Threat (a) gross side: many entries per asset are summed exactly once.
test("multi-entry per asset sums once per asset", () => {
  const records = [];
  for (let n = 1; n <= 200; n++) records.push(record(n, pay({ type: "native" }, "1000")));
  for (let n = 201; n <= 240; n++) records.push(record(n, pay(issued("USD", key(5)), "7")));
  equal(deriveGrossPrincipalByAsset(records, []), [
    { asset: { type: "native" }, stroops: "200000" },
    { asset: { type: "issued", code: "USD", issuer: key(5) }, stroops: "280" },
  ]);
  // The record bound is inclusive at 1000 and closed at 1001.
  const atBound = Array.from({ length: 1000 }, (_, i) => record(i, pay({ type: "native" }, "1")));
  equal(deriveGrossPrincipalByAsset(atBound, []), [{ asset: { type: "native" }, stroops: "1000" }]);
  throws(() => deriveGrossPrincipalByAsset(
    [...atBound, record(1001, pay({ type: "native" }, "1"))], []), unavailable);
});

// Threat (e): per-asset gross and exclusion sums are bounded at int64.
test("per-asset gross sums exactly at int64 pass, one stroop over fails closed", () => {
  equal(deriveGrossPrincipalByAsset([
    record(1, pay({ type: "native" }, "4611686018427387903")),
    record(2, pay({ type: "native" }, "4611686018427387904")),
  ], []), [{ asset: { type: "native" }, stroops: String(MAX) }]);
  equal(deriveGrossPrincipalByAsset([record(1, pay({ type: "native" }, String(MAX)))], []),
    [{ asset: { type: "native" }, stroops: String(MAX) }]);
  throws(() => deriveGrossPrincipalByAsset([
    record(1, pay({ type: "native" }, String(MAX))),
    record(2, pay({ type: "native" }, "1")),
  ], []), unavailable);
  // 20-digit amounts are outside the canonical stroop width and fail closed.
  throws(() => deriveGrossPrincipalByAsset([record(1, pay({ type: "native" }, "9223372036854775808"))], []), unavailable);
});

test("exclusion amounts are bounded cumulatively at int64", () => {
  equal(deriveGrossPrincipalByAsset([record(1, pay({ type: "native" }, "100"))],
    [{ amountStroops: String(MAX) }]), [{ asset: { type: "native" }, stroops: "100" }]);
  equal(deriveGrossPrincipalByAsset([record(1, pay({ type: "native" }, "100"))], [
    { amountStroops: "4611686018427387903" },
    { amountStroops: "4611686018427387904" },
  ]), [{ asset: { type: "native" }, stroops: "100" }]);
  throws(() => deriveGrossPrincipalByAsset([record(1, pay({ type: "native" }, "100"))], [
    { amountStroops: "4611686018427387903" },
    { amountStroops: "4611686018427387904" },
    { amountStroops: "1" },
  ]), unavailable);
  throws(() => deriveGrossPrincipalByAsset([], [{ amountStroops: "9223372036854775808" }]), unavailable);
});

// Additional edges: a 'native' asset code is not the native row; operation type bounds.
test("issued code 'native' does not collide with the native row; operationType bounds", () => {
  const rows = deriveGrossPrincipalByAsset([
    record(1, pay(issued("native", key(5)), "9")),
    record(2, pay({ type: "native" }, "4")),
  ], []);
  equal(rows, [
    { asset: { type: "native" }, stroops: "4" },
    { asset: { type: "issued", code: "native", issuer: key(5) }, stroops: "9" },
  ]);
  for (const operationTypes of [[0], [65535], [0, 65535]]) {
    equal(deriveGrossPrincipalByAsset(
      [{ ...record(1, pay({ type: "native" }, "1")), operationTypes }], []),
      [{ asset: { type: "native" }, stroops: "1" }]);
  }
  for (const bad of [[-1], [65536], [1.5], ["1"]]) {
    throws(() => deriveGrossPrincipalByAsset(
      [{ ...record(1, pay({ type: "native" }, "1")), operationTypes: bad }], []), unavailable);
  }
  equal(deriveGrossPrincipalByAsset([], []), []);
});
