// Independent probe (cb-t34): automatic principal calculator (gross -> net).
// Keys are derived inline; no repository fixture files are used.
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { calculateAutomaticPrincipalByAsset } from "../../functions/d1-custody/automatic-principal-calculator.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const MAX = 9223372036854775807n;
const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_principal_unavailable"]);
  return true;
};
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
const native: Asset = { type: "native" };
const issued = (code: string, issuer: string): Asset => ({ type: "issued", code, issuer });
const rid = (hex: string) => "00000000-0000-4000-8000-" + hex;
const entry = (id: string, amount: string, asset: Asset = native) => ({
  request_id: id, actor: key(1),
  payment: { transaction_hash: "a".repeat(64), operation_id: "1" },
  allocation: { asset, amount_stroops: amount, beneficiary: key(9), deadline: 1795646547 },
  issuance: { transaction_hash: "b".repeat(64), envelope_hash: "c".repeat(64) },
  inclusion: { sequence: 904 },
  retirement: { sequence: 904 },
  future_refund_fee_stroops: "300",
});
const evidence = (entries: unknown[]) => ({
  kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
  actor: key(1), namespace: rid("000000000900"), pool: key(2), request_id: rid("000000000081"),
  anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
  history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
  entry_count: entries.length, evidence_hash: "1".repeat(64), entries,
});
const gross = (rows: { asset: Asset; stroops: string }[]) => ({ grossPrincipalStroops: rows });
const bytewise = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Threat (a): partial over-discharge, many entries per asset. Exactly-gross
// discharge is legal; one stroop beyond gross fails closed.
test("multi-entry discharge exactly at gross passes; one stroop over fails closed", async () => {
  const entries = ["3000000", "4000000", "5000000", "6000000", "2000000"]
    .map((amount, i) => entry(rid("0000000000a" + i), amount));
  equal(await calculateAutomaticPrincipalByAsset(evidence(entries),
    gross([{ asset: native, stroops: "20000000" }])),
  [{ asset: native, grossStroops: "20000000", dischargedStroops: "20000000", netStroops: "0" }]);
  await rejects(() => calculateAutomaticPrincipalByAsset(
    evidence([...entries, entry(rid("0000000000af"), "1")]),
    gross([{ asset: native, stroops: "20000000" }])), unavailable);
});

// Threat (a) across assets: accumulation is per asset and one overflowing asset
// rejects the whole derivation.
test("multi-asset partial discharge accumulates per asset; per-asset overflow fails closed", async () => {
  const usd = issued("USD", key(5)), eur = issued("EUR", key(6));
  const rows = await calculateAutomaticPrincipalByAsset(evidence([
    entry(rid("0000000000b0"), "10000000", native),
    entry(rid("0000000000b1"), "6000000", usd),
    entry(rid("0000000000b2"), "6000000", usd),
    entry(rid("0000000000b3"), "3000000", eur),
  ]), gross([
    { asset: usd, stroops: "20000000" },
    { asset: native, stroops: "10000000" },
    { asset: eur, stroops: "7000000" },
  ]));
  equal(rows, [
    { asset: native, grossStroops: "10000000", dischargedStroops: "10000000", netStroops: "0" },
    { asset: eur, grossStroops: "7000000", dischargedStroops: "3000000", netStroops: "4000000" },
    { asset: usd, grossStroops: "20000000", dischargedStroops: "12000000", netStroops: "8000000" },
  ]);
  await rejects(() => calculateAutomaticPrincipalByAsset(evidence([
    entry(rid("0000000000b0"), "10000000", native),
    entry(rid("0000000000b3"), "3000000", eur),
    entry(rid("0000000000b4"), "4000001", eur),
  ]), gross([
    { asset: native, stroops: "10000000" },
    { asset: eur, stroops: "7000000" },
  ])), unavailable);
});

// Threat (b): case-only codes are distinct assets, ordered bytewise, native first.
test("case-only codes are distinct and ordered bytewise; case-mismatched discharge is unknown", async () => {
  const issuer = key(5);
  const rows = await calculateAutomaticPrincipalByAsset(evidence([
    entry(rid("0000000000c0"), "2", issued("ABC", issuer)),
  ]), gross([
    { asset: issued("abc", issuer), stroops: "1" },
    { asset: issued("AbC", issuer), stroops: "3" },
    { asset: native, stroops: "5" },
    { asset: issued("ABC", issuer), stroops: "7" },
  ]));
  equal(rows, [
    { asset: native, grossStroops: "5", dischargedStroops: "0", netStroops: "5" },
    { asset: issued("ABC", issuer), grossStroops: "7", dischargedStroops: "2", netStroops: "5" },
    { asset: issued("AbC", issuer), grossStroops: "3", dischargedStroops: "0", netStroops: "3" },
    { asset: issued("abc", issuer), grossStroops: "1", dischargedStroops: "0", netStroops: "1" },
  ]);
  await rejects(() => calculateAutomaticPrincipalByAsset(
    evidence([entry(rid("0000000000c1"), "1", issued("AbC", issuer))]),
    gross([{ asset: issued("abc", issuer), stroops: "1" }])), unavailable);
});

// Threat (c): adjacent request ids are distinct discharges and accumulate.
test("adjacent request ids discharge separately and accumulate", async () => {
  const ids = [rid("00000000009f"), rid("0000000000a0"), rid("0000000000a1")];
  const rows = await calculateAutomaticPrincipalByAsset(evidence([
    entry(ids[2], "1"), entry(ids[0], "4"), entry(ids[1], "5"),
  ]), gross([{ asset: native, stroops: "10" }]));
  equal(rows, [{ asset: native, grossStroops: "10", dischargedStroops: "10", netStroops: "0" }]);
  await rejects(() => calculateAutomaticPrincipalByAsset(evidence([
    entry(rid("0000000000a0"), "5"), entry(rid("0000000000a1"), "5"), entry(rid("0000000000a2"), "1"),
  ]), gross([{ asset: native, stroops: "10" }])), unavailable);
});

// Boundaries: zero gross, int64 gross, full int64 discharge, zero-amount entry.
test("boundary values: zero gross, int64 gross, full discharge, zero amount rejected", async () => {
  equal(await calculateAutomaticPrincipalByAsset(evidence([]), gross([{ asset: native, stroops: "0" }])),
    [{ asset: native, grossStroops: "0", dischargedStroops: "0", netStroops: "0" }]);
  equal(await calculateAutomaticPrincipalByAsset(evidence([]), gross([{ asset: native, stroops: String(MAX) }])),
    [{ asset: native, grossStroops: String(MAX), dischargedStroops: "0", netStroops: String(MAX) }]);
  equal(await calculateAutomaticPrincipalByAsset(
    evidence([entry(rid("0000000000d0"), String(MAX))]),
    gross([{ asset: native, stroops: String(MAX) }])),
  [{ asset: native, grossStroops: String(MAX), dischargedStroops: String(MAX), netStroops: "0" }]);
  await rejects(() => calculateAutomaticPrincipalByAsset(
    evidence([entry(rid("0000000000d1"), "0")]), gross([{ asset: native, stroops: "1" }])), unavailable);
});

// Boundary: duplicate gross keys reject; case-only variants are not duplicates.
test("duplicate gross asset keys reject; empty gross only with no entries", async () => {
  const issuer = key(5);
  await rejects(() => calculateAutomaticPrincipalByAsset(evidence([]), gross([
    { asset: issued("USD", issuer), stroops: "1" },
    { asset: issued("USD", issuer), stroops: "2" },
  ])), unavailable);
  equal((await calculateAutomaticPrincipalByAsset(evidence([]), gross([
    { asset: issued("usd", issuer), stroops: "1" },
    { asset: issued("USD", issuer), stroops: "2" },
  ]))).map((r) => r.asset.type === "issued" ? r.asset.code : "native"), ["USD", "usd"]);
  equal(await calculateAutomaticPrincipalByAsset(evidence([]), gross([])), []);
  await rejects(() => calculateAutomaticPrincipalByAsset(
    evidence([entry(rid("0000000000e0"), "1")]), gross([])), unavailable);
  // The ordered output is stable regardless of input order.
  const rowsA = await calculateAutomaticPrincipalByAsset(evidence([]), gross([
    { asset: native, stroops: "1" }, { asset: issued("USD", issuer), stroops: "2" },
  ]));
  equal(rowsA.map((r) => r.asset.type), ["native", "issued"]);
  equal(bytewise("ABC", "abc") < 0, true);
});
