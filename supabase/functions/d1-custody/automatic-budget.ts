import { CustodyError } from "./handler.ts";
import { calculateOperatingBudget, type OperatingBudget } from "./operating-budget.ts";
import type { PrincipalRow } from "./automatic-principal-calculator.ts";
import type { AutomaticFees } from "./automatic-fee-holds.ts";

export interface AutomaticBudgetAccount {
  readonly baseFee: string;
  readonly baseReserve: string;
  readonly native: { readonly balance: string; readonly sellingLiabilities: string };
  readonly issuedBalances: readonly { readonly code: string; readonly issuer: string; readonly balance: string; readonly sellingLiabilities: string }[];
  readonly account: { readonly subentry_count: number; readonly num_sponsoring: number; readonly num_sponsored: number };
}
export interface AutomaticBudgetInputs {
  readonly principal: readonly PrincipalRow[];
  readonly fees: AutomaticFees;
  readonly account: AutomaticBudgetAccount;
}
const unavailable = () => new CustodyError("automatic_budget_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function stroops(value: string, positive = false): bigint {
  check(/^(0|[1-9][0-9]{0,18})$/.test(value));
  const n = BigInt(value);
  check(n <= 9223372036854775807n && (!positive || n > 0n));
  return n;
}

/** Budget assembly per the automatic financial contract: net principal rows
 * are the donor liabilities of the issue action; excludedHistorical is zero;
 * otherFutureFees is the exact retained unissued + prior refund holds; the
 * current issuance fee and refund hold are the issue action inputs. Pure
 * arithmetic join over the already-validated principal/fee derivations. */
export function assembleAutomaticBudget(inputs: AutomaticBudgetInputs): Readonly<OperatingBudget> {
  try {
    check(Array.isArray(inputs.principal) && inputs.principal.length > 0);
    const issuedObligations = inputs.principal
      .filter(row => row.asset.type === "issued")
      .map(row => { check(row.asset.type === "issued");
        return { code: row.asset.code, issuer: row.asset.issuer,
          donorLiabilities: row.netStroops, excludedHistorical: "0" }; });
    const nativeNet = inputs.principal
      .filter(row => row.asset.type === "native")
      .map(row => stroops(row.netStroops))
      .reduce((a, b) => { const n = a + b; check(n <= 9223372036854775807n); return n; }, 0n);
    const unissued = stroops(inputs.fees.unissuedRefundHoldStroops);
    const prior = stroops(inputs.fees.priorRefundHoldStroops);
    const other = unissued + prior;
    check(other <= 9223372036854775807n);
    return calculateOperatingBudget({
      action: { kind: "issue",
        transactionFee: inputs.fees.currentIssuanceFeeStroops,
        futureRefundFee: inputs.fees.currentRefundHoldStroops },
      native: { balance: inputs.account.native.balance,
        sellingLiabilities: inputs.account.native.sellingLiabilities,
        donorLiabilities: String(nativeNet), excludedHistorical: "0" },
      issuedBalances: [...inputs.account.issuedBalances],
      issuedObligations,
      approvedTeamCredits: inputs.fees.approvedOperatingCreditStroops,
      confirmedPoolFeesSpent: inputs.fees.actualPoolFeesStroops,
      otherFutureFees: String(other),
      baseReserve: inputs.account.baseReserve,
      baseFee: inputs.account.baseFee,
      account: { ...inputs.account.account },
    });
  } catch {
    throw unavailable();
  }
}
