import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";

type DTO = Record<string, unknown>;
export interface FeeHoldRow { readonly requestId: string; readonly amountStroops: string }
export interface AutomaticFees {
  readonly approvedOperatingCreditStroops: string;
  readonly actualPoolFeesStroops: string;
  readonly unissuedRefundOperationIds: string[];
  readonly unissuedRefundHoldStroops: string;
  readonly priorRefundHolds: readonly FeeHoldRow[];
  readonly priorRefundHoldStroops: string;
  readonly currentIssuanceFeeStroops: string;
  readonly currentRefundHoldStroops: string;
}
export interface FeeHoldInputs {
  readonly evidence: unknown;
  readonly currentRequestId: string;
  readonly commitments: unknown[];
  readonly accountBaseFee: string;
  readonly approvedOperatingCreditStroops: string;
  readonly actualPoolFeesStroops: string;
}
const unavailable = () => new CustodyError("automatic_fee_holds_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX = 9223372036854775807n;
function stroops(value: unknown, positive = false): bigint {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value));
  const n = BigInt(value);
  check(n <= MAX && (!positive || n > 0n));
  return n;
}
function request(value: unknown): string {
  check(typeof value === "string" && uuid.test(value));
  return value;
}

/** Automatic-only fee-hold derivation: each prior evidence entry's recorded
 * future-refund commitment is retained exactly (never released or repriced);
 * the current issuance/refund fees come from the current commitment; every
 * commitment must classify as current or prior — unclassifiable commitments
 * fail closed. Host-derived actual fees and approved credits pass through. */
export async function deriveAutomaticFeeHolds(inputs: FeeHoldInputs): Promise<Readonly<AutomaticFees>> {
  try {
    const evidence = inputs.evidence;
    check(object(evidence) &&
      evidence.kind === "d1_automatic_successor_evidence" && evidence.revision === 1 &&
      evidence.network === "TESTNET");
    check(typeof evidence.evidence_hash === "string" && /^[0-9a-f]{64}$/.test(evidence.evidence_hash));
    check(Array.isArray(evidence.entries) && evidence.entry_count === evidence.entries.length);
    const currentRequestId = request(inputs.currentRequestId);
    const baseFee = stroops(inputs.accountBaseFee, true);
    const approvedCredit = stroops(inputs.approvedOperatingCreditStroops);
    const actualFees = stroops(inputs.actualPoolFeesStroops);
    const priorRequestIds = new Set<string>();
    for (const entry of evidence.entries) {
      check(object(entry) && Object.keys(entry).length === 8);
      const allocation = entry.allocation;
      check(object(allocation) && Object.keys(allocation).length === 4);
      check(typeof entry.request_id === "string" && uuid.test(entry.request_id));
      priorRequestIds.add(entry.request_id);
    }
    // Commitments classify exactly: current, prior (evidence-backed), or fail.
    const prior = new Map<string, string>();
    let current: { issuance: bigint; refund: bigint } | undefined;
    check(Array.isArray(inputs.commitments) && inputs.commitments.length > 0);
    for (const row of inputs.commitments) {
      check(object(row) && Object.keys(row).length === 11 &&
        row.kind === "d1_issuance_fee_commitment" && row.revision === 1 &&
        row.network === "TESTNET");
      const id = request(row.request_id);
      const issuance = stroops(row.issuance_fee_stroops, true);
      const refund = stroops(row.future_refund_fee_stroops, true);
      check(issuance >= baseFee && refund >= 2n * baseFee && issuance + refund <= MAX);
      if (id === currentRequestId) {
        check(current === undefined); // exactly one current commitment
        current = { issuance, refund };
        continue;
      }
      check(priorRequestIds.has(id)); // unclassifiable commitment fails closed
      check(!prior.has(id)); // one commitment per prior entry
      prior.set(id, row.future_refund_fee_stroops as string);
    }
    check(current !== undefined);
    check(prior.size === priorRequestIds.size); // every prior entry has its commitment
    const priorRefundHolds = [...prior.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([requestId, amountStroops]) => Object.freeze({ requestId, amountStroops }));
    let priorTotal = 0n;
    for (const [, amount] of prior) priorTotal += BigInt(amount);
    check(priorTotal <= MAX);
    return Object.freeze({
      approvedOperatingCreditStroops: String(approvedCredit),
      actualPoolFeesStroops: String(actualFees),
      // Unissued refund operations are host-derived from gross history minus
      // exact prior discharges and the selected current allocation; this
      // derivation carries the recorded holds, never releases them.
      unissuedRefundOperationIds: [],
      unissuedRefundHoldStroops: "0",
      priorRefundHolds: Object.freeze(priorRefundHolds),
      priorRefundHoldStroops: String(priorTotal),
      currentIssuanceFeeStroops: String(current!.issuance),
      currentRefundHoldStroops: String(current!.refund),
    });
  } catch {
    throw unavailable();
  }
}
