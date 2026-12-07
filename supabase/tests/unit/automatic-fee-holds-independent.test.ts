// Independent probe (cb-t34): automatic fee holds.
// Keys are derived inline; no repository fixture files are used.
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { deriveAutomaticFeeHolds } from "../../functions/d1-custody/automatic-fee-holds.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const MAX = 9223372036854775807n;
const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_fee_holds_unavailable"]);
  return true;
};
const rid = (hex: string) => "00000000-0000-4000-8000-" + hex;
const current = rid("000000000081");
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
const native: Asset = { type: "native" };
const entry = (id: string, refund = "300", asset: Asset = native) => ({
  request_id: id, actor: key(1),
  payment: { transaction_hash: "a".repeat(64), operation_id: "1" },
  allocation: { asset, amount_stroops: "1000000", beneficiary: key(9), deadline: 1795646847 },
  issuance: { transaction_hash: "b".repeat(64), envelope_hash: "c".repeat(64) },
  inclusion: { sequence: 904 },
  retirement: { sequence: 904 },
  future_refund_fee_stroops: refund,
});
const evidence = (entries: unknown[]) => ({
  kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
  actor: key(1), namespace: rid("000000000900"), pool: key(2), request_id: current,
  anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
  history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
  entry_count: entries.length, evidence_hash: "1".repeat(64), entries,
});
const commitment = (id: string, issuance: string, refund: string) => ({
  kind: "d1_issuance_fee_commitment", revision: 1, request_id: id,
  namespace: rid("000000000900"), network: "TESTNET", pool: key(2), authorized_by: key(1),
  reservation: { request_id: id, transaction_sequence: "10" },
  issuance_fee_stroops: issuance, future_refund_fee_stroops: refund,
  deadline: "2027-01-01T00:00:00Z",
});
const inputs = (ids: string[], refunds: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  evidence: evidence(ids.map((id) => entry(id))),
  currentRequestId: current,
  commitments: [...ids.map((id) => commitment(id, "100", refunds[id])), commitment(current, "100", "400")],
  accountBaseFee: "100", approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
  ...extra,
});

// Threat (c): prior holds with UUID-adjacent request ids, ordered bytewise.
test("adjacent prior request ids are retained exactly and sorted bytewise", async () => {
  const a0 = rid("0000000000a0"), a1 = rid("0000000000a1"), s9f = rid("00000000009f");
  const fees = await deriveAutomaticFeeHolds(
    inputs([a1, s9f, a0], { [a1]: "700", [s9f]: "300", [a0]: "500" }) as never);
  equal(fees.priorRefundHolds, [
    { requestId: s9f, amountStroops: "300" },
    { requestId: a0, amountStroops: "500" },
    { requestId: a1, amountStroops: "700" },
  ]);
  equal(fees.priorRefundHoldStroops, "1500");
  equal([fees.currentIssuanceFeeStroops, fees.currentRefundHoldStroops], ["100", "400"]);
  equal([fees.unissuedRefundOperationIds, fees.unissuedRefundHoldStroops], [[], "0"]);
});

// Threat (c) at scale: twenty adjacent ids, unsorted input, exact total.
test("twenty adjacent prior holds sort and total exactly", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => rid("0000000000" + (0x60 + i).toString(16)));
  const refunds: Record<string, string> = {};
  ids.forEach((id, i) => { refunds[id] = String(300 + i); });
  const fees = await deriveAutomaticFeeHolds(inputs([...ids].reverse(), refunds) as never);
  equal(fees.priorRefundHolds.map((h) => h.requestId), [...ids].sort());
  equal(fees.priorRefundHoldStroops, String(ids.reduce((a, id) => a + BigInt(refunds[id]), 0n)));
});

const bare = (over: Record<string, unknown>) => ({ ...inputs([], {}), ...over });

// Threat (e): retained holds bounded by int64 in aggregate.
test("prior hold totals at the int64 boundary pass; overflow fails closed", async () => {
  const big = "4611686018427387903";
  const a = rid("0000000000a0"), b = rid("0000000000a1"), c = rid("0000000000a2");
  const fees = await deriveAutomaticFeeHolds(inputs([a, b], { [a]: big, [b]: big }) as never);
  equal(fees.priorRefundHoldStroops, String(MAX - 1n));
  await rejects(() => deriveAutomaticFeeHolds(
    inputs([a, b, c], { [a]: big, [b]: big, [c]: "200" }) as never), unavailable);
  // A single commitment whose issuance + refund exceeds int64 fails closed.
  await rejects(() => deriveAutomaticFeeHolds(
    bare({ commitments: [commitment(current, "100", String(MAX))] }) as never), unavailable);
});

// Boundary: refund must be at least 2x base fee; exactly 2x is legal.
test("refund boundary at exactly 2x base fee passes, one stroop below fails", async () => {
  const fees = await deriveAutomaticFeeHolds(
    bare({ commitments: [commitment(current, "100", "200")] }) as never);
  equal(fees.currentRefundHoldStroops, "200");
  await rejects(() => deriveAutomaticFeeHolds(
    bare({ commitments: [commitment(current, "100", "199")] }) as never), unavailable);
});

// Holds are asset-agnostic and the commitment, not the evidence field, is authoritative.
test("holds ignore asset and use the commitment amount, not the evidence amount", async () => {
  const a = rid("0000000000a0"), b = rid("0000000000a1"), c = rid("0000000000a2");
  const fees = await deriveAutomaticFeeHolds({
    evidence: evidence([
      entry(a, "300", native),
      entry(b, "500", { type: "issued", code: "USD", issuer: key(5) }),
      entry(c, "900", { type: "issued", code: "usd", issuer: key(5) }),
    ]),
    currentRequestId: current,
    commitments: [commitment(a, "100", "300"), commitment(b, "100", "5000"),
      commitment(c, "100", "700"), commitment(current, "100", "400")],
    accountBaseFee: "100", approvedOperatingCreditStroops: "50000000",
    actualPoolFeesStroops: "0",
  });
  equal(fees.priorRefundHolds, [
    { requestId: a, amountStroops: "300" },
    { requestId: b, amountStroops: "5000" },
    { requestId: c, amountStroops: "700" },
  ]);
  equal(fees.priorRefundHoldStroops, "6000");
});

// Additional edges: prior id equal to the current id, duplicate prior commitment,
// pass-through of host credits at the int64 boundary.
test("prior id equal to current id, duplicate prior commitment, and credit pass-through", async () => {
  // The current request appearing in prior evidence cannot be classified.
  await rejects(() => deriveAutomaticFeeHolds(
    bare({ evidence: evidence([entry(current)]) }) as never), unavailable);
  // Two commitments for one prior entry fail closed.
  const a = rid("0000000000a0");
  await rejects(() => deriveAutomaticFeeHolds(bare({
    evidence: evidence([entry(a)]),
    commitments: [commitment(a, "100", "300"), commitment(a, "100", "300"),
      commitment(current, "100", "400")],
  }) as never), unavailable);
  // Host-derived credits/fees pass through unchanged at the int64 boundary.
  const fees = await deriveAutomaticFeeHolds(bare({
    approvedOperatingCreditStroops: String(MAX), actualPoolFeesStroops: String(MAX),
  }) as never);
  equal([fees.approvedOperatingCreditStroops, fees.actualPoolFeesStroops], [String(MAX), String(MAX)]);
  await rejects(() => deriveAutomaticFeeHolds(
    bare({ approvedOperatingCreditStroops: "9223372036854775808" }) as never), unavailable);
});
