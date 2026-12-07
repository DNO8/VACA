import { deepStrictEqual as equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { assembleAutomaticBudget } from "../../functions/d1-custody/automatic-budget.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_budget_unavailable"]);
  return true;
};
const account = { baseFee: "100", baseReserve: "5000000",
  native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [],
  account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } };
const fees = { approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
  unissuedRefundOperationIds: [], unissuedRefundHoldStroops: "0",
  priorRefundHolds: [], priorRefundHoldStroops: "0",
  currentIssuanceFeeStroops: "100", currentRefundHoldStroops: "300" };

test("native-only first issuance: exact budget derivation", () => {
  const budget = assembleAutomaticBudget({
    principal: [{ asset: { type: "native" }, grossStroops: "20000000", dischargedStroops: "0", netStroops: "20000000" }],
    fees, account });
  equal(budget, { currentMinimum: "10000000", otherFutureFees: "0", newClaimantReserve: "10000000",
    transactionFee: "100", newFutureRefundFee: "300", requiredOperating: "20000400",
    teamCap: "50000000", physicalCap: "80000000", availableOperating: "50000000",
    remainingOperating: "29999600" });
});

test("issued obligations use net principal; holds aggregate into otherFutureFees", () => {
  const usd = { type: "issued" as const, code: "USD", issuer: key(5) };
  const accountIssued = { ...account, issuedBalances: [{ code: "USD", issuer: key(5), balance: "12000000", sellingLiabilities: "1000000" }] };
  const feesHeld = { ...fees, priorRefundHolds: [{ requestId: "00000000-0000-4000-8000-000000000001", amountStroops: "300" }],
    priorRefundHoldStroops: "300", unissuedRefundHoldStroops: "100" };
  const budget = assembleAutomaticBudget({
    principal: [
      { asset: { type: "native" }, grossStroops: "20000000", dischargedStroops: "5000000", netStroops: "15000000" },
      { asset: usd, grossStroops: "12000000", dischargedStroops: "2000000", netStroops: "10000000" },
    ],
    fees: feesHeld, account: accountIssued });
  equal(budget.otherFutureFees, "400"); // unissued 100 + prior 300
  equal(budget.physicalCap, "85000000"); // 100000000 - (0 + 15000000 + 0)
  equal(budget.availableOperating, "50000000"); // team cap binds below physical
  equal(budget.remainingOperating, "29999200"); // 50000000 - 20000800
});

test("team cap binds when credit minus fees is lower, still sufficient", () => {
  const feesCapped = { ...fees, approvedOperatingCreditStroops: "45000000", actualPoolFeesStroops: "10000000" };
  const budget = assembleAutomaticBudget({
    principal: [{ asset: { type: "native" }, grossStroops: "20000000", dischargedStroops: "0", netStroops: "20000000" }],
    fees: feesCapped, account });
  equal(budget.teamCap, "35000000");
  equal(budget.availableOperating, "35000000"); // below physical 80000000
  equal(budget.remainingOperating, "14999600"); // 35000000 - 20000400
});

test("insufficient funds fail closed", () => {
  const feesShort = { ...fees, approvedOperatingCreditStroops: "100", actualPoolFeesStroops: "0" };
  throws(() => assembleAutomaticBudget({
    principal: [{ asset: { type: "native" }, grossStroops: "20000000", dischargedStroops: "0", netStroops: "20000000" }],
    fees: feesShort, account }), unavailable);
  // Issued balance below net obligation fails closed.
  throws(() => assembleAutomaticBudget({
    principal: [{ asset: { type: "issued", code: "USD", issuer: key(5) },
      grossStroops: "12000000", dischargedStroops: "0", netStroops: "12000000" }],
    fees, account }), unavailable);
  // No principal rows fail closed.
  throws(() => assembleAutomaticBudget({ principal: [], fees, account }), unavailable);
});
