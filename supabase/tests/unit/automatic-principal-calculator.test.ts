import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { calculateAutomaticPrincipalByAsset } from "../../functions/d1-custody/automatic-principal-calculator.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_principal_unavailable"]);
  return true;
};
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
type Entry = { request_id: string; actor: string;
  payment: { transaction_hash: string; operation_id: string };
  allocation: { asset: Asset; amount_stroops: string; beneficiary: string; deadline: number };
  issuance: { transaction_hash: string; envelope_hash: string; sequence: string; attempt_id: string; outcome_hash: string; claimable_balance_id: string };
  inclusion: { sequence: number; hash: string; closedAt: number };
  retirement: { sequence: number; hash: string; closedAt: number; account_sequence: string; last_modified_ledger: number };
  future_refund_fee_stroops: string };

const beneficiary = key(9);
const gross = "20000000";
const mk = (n: number, amount = gross, asset: Asset = { type: "native" }): Entry => ({
  request_id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), actor: key(1),
  payment: { transaction_hash: "a".repeat(63) + String(n % 10), operation_id: String(n) },
  allocation: { asset, amount_stroops: amount, beneficiary, deadline: 1795646547 + 300 },
  issuance: { transaction_hash: "b".repeat(63) + String(n % 10), envelope_hash: "c".repeat(64),
    sequence: String(10 + n), attempt_id: "00000000-0000-4000-8000-" + String(n + 100).padStart(12, "0"),
    outcome_hash: "d".repeat(64), claimable_balance_id: "00000000" + "e".repeat(64) },
  inclusion: { sequence: 904, hash: "f".repeat(64), closedAt: 1001 },
  retirement: { sequence: 904, hash: "f".repeat(64), closedAt: 1001, account_sequence: String(10 + n), last_modified_ledger: 904 },
  future_refund_fee_stroops: "300",
});

test("no prior evidence: full gross principal remains net", async () => {
  const rows = await calculateAutomaticPrincipalByAsset({
    kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
    request_id: "00000000-0000-4000-8000-000000000081",
    anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
    history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
    entry_count: 0, evidence_hash: "1".repeat(64), entries: [],
  }, { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }] });
  equal(rows, [{ asset: { type: "native" }, grossStroops: gross, dischargedStroops: "0", netStroops: gross }]);
});

test("prior discharges subtract once by asset, ordered", async () => {
  const usd = { type: "issued" as const, code: "USD", issuer: key(5) };
  const rows = await calculateAutomaticPrincipalByAsset({
    kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
    request_id: "00000000-0000-4000-8000-000000000081",
    anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
    history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
    entry_count: 2, evidence_hash: "1".repeat(64),
    entries: [mk(1), mk(2, "5000000", usd)],
  }, { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }, { asset: usd, stroops: "7000000" }] });
  equal(rows, [
    { asset: { type: "native" }, grossStroops: gross, dischargedStroops: gross, netStroops: "0" },
    { asset: usd, grossStroops: "7000000", dischargedStroops: "5000000", netStroops: "2000000" },
  ]);
});

test("over-discharge and unknown-asset discharge fail closed", async () => {
  const evidence = (entries: Entry[]) => ({
    kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
    request_id: "00000000-0000-4000-8000-000000000081",
    anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
    history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
    entry_count: entries.length, evidence_hash: "1".repeat(64), entries });
  await rejects(() => calculateAutomaticPrincipalByAsset(evidence([mk(1), mk(2)]),
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }] }), unavailable);
  const usd = { type: "issued" as const, code: "USD", issuer: key(5) };
  await rejects(() => calculateAutomaticPrincipalByAsset(evidence([mk(1, "1", usd)]),
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }] }), unavailable);
});

test("malformed evidence or gross fails closed", async () => {
  const base = {
    kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
    request_id: "00000000-0000-4000-8000-000000000081",
    anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
    history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
    entry_count: 1, evidence_hash: "1".repeat(64), entries: [mk(1)] };
  for (const bad of [
    { ...base, kind: "d1_initial_financial_snapshot" },
    { ...base, revision: 2 },
    { ...base, network: "PUBLICNET" },
    { ...base, entries: null },
    { ...base, entry_count: 2 },
  ]) {
    await rejects(() => calculateAutomaticPrincipalByAsset(bad as never,
      { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }] }), unavailable);
  }
  for (const grossBad of [
    { grossPrincipalStroops: [] },
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: "-1" }] },
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: "1.5" }] },
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: "01" }] },
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: "9223372036854775808" }] },
    { grossPrincipalStroops: [{ asset: { type: "native" }, stroops: gross }, { asset: { type: "native" }, stroops: gross }] },
  ]) {
    await rejects(() => calculateAutomaticPrincipalByAsset(base as never, grossBad as never), unavailable);
  }
});
