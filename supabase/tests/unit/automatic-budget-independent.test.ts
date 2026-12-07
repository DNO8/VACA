// Independent probe (cb-t34): automatic budget assembly.
// Keys are derived inline; no repository fixture files are used.
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { assembleAutomaticBudget } from "../../functions/d1-custody/automatic-budget.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const MAX = 9223372036854775807n;
const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_budget_unavailable"]);
  return true;
};
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
const native: Asset = { type: "native" };
const issued = (code: string, issuer: string): Asset => ({ type: "issued", code, issuer });
const row = (asset: Asset, net: string, gross = net, discharged = "0") =>
  ({ asset, grossStroops: gross, dischargedStroops: discharged, netStroops: net });
const fees = (over: Record<string, unknown> = {}) => ({
  approvedOperatingCreditStroops: "50000000", actualPoolFeesStroops: "0",
  unissuedRefundOperationIds: [] as string[], unissuedRefundHoldStroops: "0",
  priorRefundHolds: [] as unknown[], priorRefundHoldStroops: "0",
  currentIssuanceFeeStroops: "100", currentRefundHoldStroops: "300", ...over,
});
const account = (over: Record<string, unknown> = {}) => ({
  baseFee: "100", baseReserve: "5000000",
  native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [] as unknown[],
  account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 }, ...over,
});
const base = { currentMinimum: "10000000", otherFutureFees: "0", newClaimantReserve: "10000000",
  transactionFee: "100", newFutureRefundFee: "300" };

// Threat (d): many issued balances with obligations, exact budget fields.
test("multiple issued balances are protected independently of the native cap", () => {
  const usd = issued("USD", key(5)), eur = issued("EUR", key(6)), zzz = issued("ZZZ", key(1));
  const budget = assembleAutomaticBudget({
    principal: [row(native, "15000000", "20000000", "5000000"), row(usd, "10000000"),
      row(eur, "5000000"), row(zzz, "0", "1000")],
    fees: fees(), account: account({ issuedBalances: [
      { code: "USD", issuer: key(5), balance: "12000000", sellingLiabilities: "1000000" },
      { code: "EUR", issuer: key(6), balance: "5000000", sellingLiabilities: "0" },
      { code: "ZZZ", issuer: key(1), balance: "1000", sellingLiabilities: "0" },
    ] }),
  } as never);
  equal(budget, { ...base, requiredOperating: "20000400", teamCap: "50000000",
    physicalCap: "85000000", availableOperating: "50000000", remainingOperating: "29999600" });
});

// Threat (d): high sponsorship counts scale the reserve multiplier exactly.
test("high sponsorship counts scale the minimum reserve multiplier", () => {
  const budget = assembleAutomaticBudget({
    principal: [row(native, "0")],
    fees: fees({ approvedOperatingCreditStroops: "20000000000" }),
    account: account({ native: { balance: "1000000000000", sellingLiabilities: "0" },
      account: { subentry_count: 100, num_sponsoring: 1000, num_sponsored: 100 } }),
  } as never);
  equal(budget, { currentMinimum: "5010000000", otherFutureFees: "0",
    newClaimantReserve: "10000000", transactionFee: "100", newFutureRefundFee: "300",
    requiredOperating: "5020000400", teamCap: "20000000000", physicalCap: "1000000000000",
    availableOperating: "20000000000", remainingOperating: "14979999600" });
});

// Threat (d): maximum account counts (4294967295) stay exact int64 arithmetic.
test("maximum sponsorship counts at the uint32 bound derive exact reserves", () => {
  const counts = { subentry_count: 4294967295, num_sponsoring: 4294967295, num_sponsored: 4294967295 };
  const budget = assembleAutomaticBudget({
    principal: [row(native, "0")],
    fees: fees({ approvedOperatingCreditStroops: "10000000000",
      currentIssuanceFeeStroops: "1", currentRefundHoldStroops: "2" }),
    account: account({ baseFee: "1", baseReserve: "1",
      native: { balance: "10000000000", sellingLiabilities: "0" }, account: counts }),
  } as never);
  equal(budget, { currentMinimum: "4294967297", otherFutureFees: "0", newClaimantReserve: "2",
    transactionFee: "1", newFutureRefundFee: "2", requiredOperating: "4294967302",
    teamCap: "10000000000", physicalCap: "10000000000", availableOperating: "10000000000",
    remainingOperating: "5705032698" });
});

// Threat (e): required operating exactly at int64 is legal; one stroop more fails.
test("required operating exactly at int64 passes with zero remaining; over fails closed", () => {
  const limitAccount = account({ baseFee: "1", baseReserve: "1",
    native: { balance: String(MAX), sellingLiabilities: "0" } });
  const limitFees = fees({ approvedOperatingCreditStroops: String(MAX),
    priorRefundHoldStroops: String(MAX - 7n),
    currentIssuanceFeeStroops: "1", currentRefundHoldStroops: "2" });
  equal(assembleAutomaticBudget({
    principal: [row(native, "0")], fees: limitFees, account: limitAccount,
  } as never), { currentMinimum: "2", otherFutureFees: String(MAX - 7n),
    newClaimantReserve: "2", transactionFee: "1", newFutureRefundFee: "2",
    requiredOperating: String(MAX), teamCap: String(MAX), physicalCap: String(MAX),
    availableOperating: String(MAX), remainingOperating: "0" });
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0")],
    fees: { ...limitFees, unissuedRefundHoldStroops: "1" }, account: limitAccount,
  } as never), unavailable);
});

// Boundaries: multiplier overflow, negative multiplier, out-of-range counts.
test("reserve multiplier overflow, negative multiplier and count bounds fail closed", () => {
  const counts = (c: Record<string, number>) => account({ account: c });
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0")], fees: fees(),
    account: account({ baseReserve: String(MAX) }),
  } as never), unavailable);
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0")], fees: fees(),
    account: counts({ subentry_count: 0, num_sponsoring: 0, num_sponsored: 5 }),
  } as never), unavailable);
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0")], fees: fees(),
    account: counts({ subentry_count: 4294967296, num_sponsoring: 0, num_sponsored: 0 }),
  } as never), unavailable);
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0")], fees: fees(),
    account: counts({ subentry_count: -1, num_sponsoring: 0, num_sponsored: 0 }),
  } as never), unavailable);
});

// Threat (b) cross-check: case-only issued balance keys are distinct assets.
test("case-only issued balance keys are distinct; duplicates and unpaired keys fail closed", () => {
  const usdL = issued("usd", key(5)), usdU = issued("USD", key(5));
  const budget = assembleAutomaticBudget({
    principal: [row(native, "0"), row(usdL, "3000"), row(usdU, "5000")],
    fees: fees(),
    account: account({ issuedBalances: [
      { code: "usd", issuer: key(5), balance: "3000", sellingLiabilities: "0" },
      { code: "USD", issuer: key(5), balance: "5000", sellingLiabilities: "0" },
    ] }),
  } as never);
  equal(budget, { ...base, requiredOperating: "20000400", teamCap: "50000000",
    physicalCap: "100000000", availableOperating: "50000000", remainingOperating: "29999600" });
  // Duplicate balance key.
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0"), row(usdU, "3000")], fees: fees(),
    account: account({ issuedBalances: [
      { code: "USD", issuer: key(5), balance: "3000", sellingLiabilities: "0" },
      { code: "USD", issuer: key(5), balance: "4000", sellingLiabilities: "0" },
    ] }),
  } as never), unavailable);
  // Balance without obligation, and obligation without balance.
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0"), row(usdU, "0")], fees: fees(),
    account: account({ issuedBalances: [
      { code: "USD", issuer: key(5), balance: "1", sellingLiabilities: "0" },
      { code: "EUR", issuer: key(6), balance: "1", sellingLiabilities: "0" },
    ] }),
  } as never), unavailable);
  throws(() => assembleAutomaticBudget({
    principal: [row(native, "0"), row(usdU, "0")], fees: fees(), account: account(),
  } as never), unavailable);
});

// Additional edge: native rows are summed, and unissued + prior holds combine.
test("native rows sum; unissued and prior holds combine into otherFutureFees", () => {
  const summed = assembleAutomaticBudget({
    principal: [row(native, "10"), row(native, "20")], fees: fees(), account: account(),
  } as never);
  equal((summed as { physicalCap: string }).physicalCap, "99999970");
  equal((summed as { remainingOperating: string }).remainingOperating, "29999600");
  const combined = assembleAutomaticBudget({
    principal: [row(native, "0")],
    fees: fees({ unissuedRefundHoldStroops: "100", priorRefundHoldStroops: "300" }),
    account: account(),
  } as never);
  equal((combined as { otherFutureFees: string }).otherFutureFees, "400");
  equal((combined as { requiredOperating: string }).requiredOperating, "20000800");
});
