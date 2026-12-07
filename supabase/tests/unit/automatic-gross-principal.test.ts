import { deepStrictEqual as equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { deriveGrossPrincipalByAsset } from "../../functions/d1-custody/automatic-gross-principal.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_gross_principal_unavailable"]);
  return true;
};
// Full 22-key IncludedTransactionObservation producer shape.
const mk = (n: number, overrides: Record<string, unknown> = {}) => Object.assign({
  network: "TESTNET", transactionHash: "a".repeat(63) + String(n % 10), source: key(7),
  sequence: String(10 + n), feePayer: key(7), feeChargedStroops: "100", feeBidStroops: "100",
  outcome: "success", ledger: 903, ledgerHash: "f".repeat(64), closedAt: 1000,
  pagingToken: String((903n << 32n) + BigInt(n * 4096)), envelopeXdr: "AQID", resultXdr: "AAAA",
  operationTypes: [1], poolOperationSourceIndices: [0],
  raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "1000000", to: key(2) } } },
  context: { pool: key(2), firstLedger: 900, checkpoint: null },
}, overrides);

test("native payments sum once, ordered", () => {
  const rows = deriveGrossPrincipalByAsset([mk(1), mk(2, { raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "500000", to: key(2) } } } })], []);
  equal(rows, [{ asset: { type: "native" }, stroops: "1500000" }]);
});

test("issued assets aggregate bytewise; native first", () => {
  const usd = { type: "issued" as const, code: "USD", issuer: key(5) };
  const a0 = { type: "issued" as const, code: "A0", issuer: key(5) };
  const withAsset = (asset: object, amount: string) => ({ raw: { transaction: { payment: { asset, amountStroops: amount, to: key(2) } } } });
  const rows = deriveGrossPrincipalByAsset([
    mk(1, withAsset(usd, "100")),
    mk(2, withAsset({ type: "native" }, "50")),
    mk(3, withAsset(a0, "7")),
    mk(4, withAsset(usd, "3")),
  ], []);
  equal(rows, [
    { asset: { type: "native" }, stroops: "50" },
    { asset: { type: "issued", code: "A0", issuer: key(5) }, stroops: "7" },
    { asset: { type: "issued", code: "USD", issuer: key(5) }, stroops: "103" },
  ]);
});

test("failed payments contribute no principal", () => {
  const rows = deriveGrossPrincipalByAsset([
    mk(1),
    mk(2, { outcome: "failed", raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "999999", to: key(2) } } } }),
  ], []);
  equal(rows, [{ asset: { type: "native" }, stroops: "1000000" }]);
});

test("malformed records fail closed", () => {
  for (const bad of [
    null, "x", 42, { nope: true },
    { ...mk(1), extra: 1 },
    { ...mk(1), transactionHash: "nothex" },
    { ...mk(1), source: "not-a-key" },
    { ...mk(1), outcome: "pending" },
    { ...mk(1), raw: null },
    { ...mk(1), raw: { transaction: null } },
    { ...mk(1), raw: { transaction: { payment: null } } },
    { ...mk(1), raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "0", to: key(2) } } } },
    { ...mk(1), raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "1.5", to: key(2) } } } },
    { ...mk(1), raw: { transaction: { payment: { asset: { type: "issued", code: "BAD-CODE", issuer: key(5) }, amountStroops: "1", to: key(2) } } } },
    { ...mk(1), raw: { transaction: { payment: { asset: { type: "issued", code: "USD", issuer: "not-a-key" }, amountStroops: "1", to: key(2) } } } },
  ]) {
    throws(() => deriveGrossPrincipalByAsset([bad], []), unavailable);
  }
});

test("empty history yields no rows; exclusions are bounded amounts only", () => {
  equal(deriveGrossPrincipalByAsset([], []), []);
  throws(() => deriveGrossPrincipalByAsset([], [{ amountStroops: "-1" }]), unavailable);
  throws(() => deriveGrossPrincipalByAsset([], [{ amountStroops: "1", extra: true } as never]), unavailable);
});
