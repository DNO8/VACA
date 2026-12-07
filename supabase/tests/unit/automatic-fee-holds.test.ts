import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { deriveAutomaticFeeHolds } from "../../functions/d1-custody/automatic-fee-holds.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_fee_holds_unavailable"]);
  return true;
};
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const mkRequest = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const mkEntry = (n: number, refund: string, asset: Asset = { type: "native" }) => ({
  request_id: mkRequest(n), actor: key(1),
  payment: { transaction_hash: "a".repeat(63) + String(n % 10), operation_id: String(n) },
  allocation: { asset, amount_stroops: "1000000", beneficiary: key(9), deadline: 1795646847 },
  issuance: { transaction_hash: "b".repeat(63) + String(n % 10), envelope_hash: "c".repeat(64),
    sequence: String(10 + n), attempt_id: mkRequest(n + 100), outcome_hash: "d".repeat(64),
    claimable_balance_id: "00000000" + "e".repeat(64) },
  inclusion: { sequence: 904, hash: "f".repeat(64), closedAt: 1001 },
  retirement: { sequence: 904, hash: "f".repeat(64), closedAt: 1001, account_sequence: String(10 + n), last_modified_ledger: 904 },
  future_refund_fee_stroops: refund,
});
const commitment = (n: number, issuance: string, refund: string) => ({
  kind: "d1_issuance_fee_commitment", revision: 1, request_id: mkRequest(n),
  namespace: "00000000-0000-4000-8000-000000000900", network: "TESTNET", pool: key(2),
  authorized_by: key(1), reservation: { request_id: mkRequest(n), transaction_sequence: String(10 + n) },
  issuance_fee_stroops: issuance, future_refund_fee_stroops: refund,
  deadline: "2027-01-01T00:00:00Z",
});

test("first issuance: empty prior holds, current fees from current commitment", async () => {
  const fees = await deriveAutomaticFeeHolds({
    evidence: { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
      actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
      request_id: mkRequest(5), anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
      history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
      entry_count: 0, evidence_hash: "1".repeat(64), entries: [] },
    currentRequestId: mkRequest(5),
    commitments: [commitment(5, "100", "300")],
    accountBaseFee: "100",
    approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
  });
  equal(fees, { approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
    unissuedRefundOperationIds: [], unissuedRefundHoldStroops: "0",
    priorRefundHolds: [], priorRefundHoldStroops: "0",
    currentIssuanceFeeStroops: "100", currentRefundHoldStroops: "300" });
});

test("prior entries: exact held refund commitments, unissued ids beyond gross excluded", async () => {
  const fees = await deriveAutomaticFeeHolds({
    evidence: { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
      actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
      request_id: mkRequest(7), anchor: { sequence: 904, hash: "0".repeat(64), closedAt: 1001 },
      history: { first_ledger: 900, cursor: "100", page_count: 1, record_count: 2 },
      entry_count: 2, evidence_hash: "1".repeat(64), entries: [mkEntry(1, "300"), mkEntry(3, "500")] },
    currentRequestId: mkRequest(7),
    commitments: [commitment(1, "100", "300"), commitment(3, "100", "500"), commitment(7, "100", "400")],
    accountBaseFee: "100",
    approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
  });
  equal(fees.priorRefundHolds, [{ requestId: mkRequest(1), amountStroops: "300" }, { requestId: mkRequest(3), amountStroops: "500" }]);
  equal(fees.priorRefundHoldStroops, "800");
  equal(fees.unissuedRefundOperationIds, []);
  equal(fees.unissuedRefundHoldStroops, "0");
  equal(fees.currentIssuanceFeeStroops, "100");
  equal(fees.currentRefundHoldStroops, "400");
});

test("malformed inputs fail closed", async () => {
  const base = { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: key(1), namespace: "00000000-0000-4000-8000-000000000900", pool: key(2),
    request_id: mkRequest(5), anchor: { sequence: 903, hash: "0".repeat(64), closedAt: 1000 },
    history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 0 },
    entry_count: 0, evidence_hash: "1".repeat(64), entries: [] };
  const good = { evidence: base, currentRequestId: mkRequest(5),
    commitments: [commitment(5, "100", "300")], accountBaseFee: "100",
    approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0" };
  for (const bad of [
    { ...good, evidence: { ...base, kind: "other" } },
    { ...good, commitments: [] }, // current commitment missing
    { ...good, commitments: [commitment(5, "100", "300"), commitment(5, "101", "301")] }, // duplicate current
    { ...good, accountBaseFee: "0" },
    { ...good, commitments: [commitment(5, "99", "300")] }, // below base fee
    { ...good, commitments: [commitment(5, "100", "199")] }, // refund below 2x base
    { ...good, currentRequestId: "nope" },
  ]) {
    await rejects(() => deriveAutomaticFeeHolds(bad as never), unavailable);
  }
  // prior entry without a matching commitment fails closed
  await rejects(() => deriveAutomaticFeeHolds({
    evidence: { ...base, entries: [mkEntry(1, "300")], entry_count: 1 },
    currentRequestId: mkRequest(5),
    commitments: [commitment(5, "100", "300")], accountBaseFee: "100",
    approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0" }) as never, unavailable);
  // commitment for an unrelated request (no evidence entry, not current) fails closed: unclassifiable
  await rejects(() => deriveAutomaticFeeHolds({
    evidence: base, currentRequestId: mkRequest(5),
    commitments: [commitment(5, "100", "300"), commitment(9, "100", "300")], accountBaseFee: "100",
    approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0" }) as never, unavailable);
});
