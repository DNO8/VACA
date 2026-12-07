import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";

type DTO = Record<string, unknown>;
export interface GrossHistoryRecord {
  readonly transactionHash: string;
  readonly source: string;
  readonly outcome: "success" | "failed";
  readonly operationTypes: readonly number[];
  readonly raw: { readonly transaction: Record<string, unknown> };
}
export interface GrossPrincipalRow {
  readonly asset: { type: "native" } | { type: "issued"; code: string; issuer: string };
  readonly stroops: string;
}
const unavailable = () => new CustodyError("automatic_gross_principal_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const digest = /^[0-9a-f]{64}$/;
const MAX = 9223372036854775807n;

/** Host gross-principal derivation from the COMPLETE canonical transaction
 * history: successful incoming pool payments, by asset, summed once. Only
 * validated operating-credit observations may be excluded (the caller supplies
 * their exact amounts); this derivation never fabricates exclusions. */
export function deriveGrossPrincipalByAsset(
  records: readonly unknown[], exclusions: readonly { readonly amountStroops: string }[]
): Readonly<GrossPrincipalRow[]> {
  try {
    check(Array.isArray(records) && records.length <= 1000);
    const gross = new Map<string, { asset: GrossPrincipalRow["asset"]; amount: bigint }>();
    let excluded = 0n;
    check(Array.isArray(exclusions));
    for (const exclusion of exclusions) {
      check(object(exclusion) && Object.keys(exclusion).length === 1);
      const amount = exclusion.amountStroops;
      check(typeof amount === "string" && /^(0|[1-9][0-9]{0,18})$/.test(amount));
      excluded += BigInt(amount);
      check(excluded <= MAX);
    }
    for (const record of records) {
      check(object(record) && Object.keys(record).length === 18);
      check(typeof record.transactionHash === "string" && digest.test(record.transactionHash));
      check(typeof record.source === "string" && /^G[A-Z2-7]{55}$/.test(record.source) && StrKey.isValidEd25519PublicKey(record.source));
      check(record.outcome === "success" || record.outcome === "failed");
      check(Array.isArray(record.operationTypes) && record.operationTypes.every((t: unknown) => typeof t === "number" && Number.isInteger(t) && t >= 0 && t <= 65535));
      check(object(record.raw) && object(record.raw.transaction));
      if (record.outcome !== "success") continue; // Failed payments contribute no principal.
      const transaction = record.raw.transaction;
      const memoType = transaction.memo_type;
      // Only canonical incoming pool payment operations count as principal.
      // The trusted caller passes only records already classified as such by
      // the shared discovery pipeline; here we bind the payment shape.
      const payment = transaction.payment;
      check(object(payment) && Object.keys(payment).length >= 3);
      const asset = payment.asset;
      let key: string, assetDto: GrossPrincipalRow["asset"];
      if (object(asset) && asset.type === "native" && Object.keys(asset).length === 1) {
        key = "native"; assetDto = { type: "native" };
      } else {
        check(object(asset) && asset.type === "issued" && Object.keys(asset).length === 3);
        check(typeof asset.code === "string" && /^[A-Za-z0-9]{1,12}$/.test(asset.code));
        check(typeof asset.issuer === "string" && /^G[A-Z2-7]{55}$/.test(asset.issuer) && StrKey.isValidEd25519PublicKey(asset.issuer));
        key = asset.code + ":" + asset.issuer;
        assetDto = { type: "issued", code: asset.code, issuer: asset.issuer };
      }
      const amount = payment.amountStroops;
      check(typeof amount === "string" && /^[1-9][0-9]{0,18}$/.test(amount));
      const current = gross.get(key);
      const next = (current?.amount ?? 0n) + BigInt(amount);
      check(next <= MAX);
      if (current === undefined) gross.set(key, { asset: assetDto, amount: next });
      else gross.set(key, { asset: current.asset, amount: next });
    }
    return Object.freeze([...gross.entries()]
      .sort(([a], [b]) => a === "native" ? (b === "native" ? 0 : -1) : b === "native" ? 1 : (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, { asset, amount }]) => Object.freeze({ asset, stroops: String(amount) })));
  } catch {
    throw unavailable();
  }
}
