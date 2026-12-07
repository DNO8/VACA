import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";

type DTO = Record<string, unknown>;
export interface PrincipalRow {
  readonly asset: { type: "native" } | { type: "issued"; code: string; issuer: string };
  readonly grossStroops: string;
  readonly dischargedStroops: string;
  readonly netStroops: string;
}
export interface GrossPrincipalInput {
  readonly grossPrincipalStroops: { readonly asset: PrincipalRow["asset"]; readonly stroops: string }[];
}
const unavailable = () => new CustodyError("automatic_principal_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const MAX = 9223372036854775807n;
const uint64 = /^[0-9]{1,20}$/;
function stroops(value: unknown, positive = false): bigint {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value));
  const n = BigInt(value);
  check(n <= MAX && (!positive || n > 0n));
  return n;
}
function assetOf(value: unknown): PrincipalRow["asset"] & { key: string } {
  check(object(value));
  if (value.type === "native") {
    check(Object.keys(value).length === 1);
    return { type: "native", key: "native" };
  }
  check(value.type === "issued" && Object.keys(value).length === 3);
  check(typeof value.code === "string" && /^[A-Za-z0-9]{1,12}$/.test(value.code));
  check(typeof value.issuer === "string" && /^G[A-Z2-7]{55}$/.test(value.issuer) && StrKey.isValidEd25519PublicKey(value.issuer));
  // Bytewise (code, issuer) ordering, native always first.
  return { type: "issued", code: value.code, issuer: value.issuer, key: value.code + ":" + value.issuer };
}

/** Automatic-only principal derivation: exact prior full allocations from the
 * SQL070 evidence are discharged once by asset; net = gross − discharged ≥ 0.
 * The gross input is trusted-host-derived from complete canonical XDR history
 * (T34 host wiring); this calculator never fabricates or releases holds. */
export async function calculateAutomaticPrincipalByAsset(
  evidence: unknown, grossInput: GrossPrincipalInput
): Promise<Readonly<PrincipalRow[]>> {
  try {
    check(object(evidence) &&
      evidence.kind === "d1_automatic_successor_evidence" && evidence.revision === 1 &&
      evidence.network === "TESTNET");
    check(typeof evidence.actor === "string" && /^G[A-Z2-7]{55}$/.test(evidence.actor) && StrKey.isValidEd25519PublicKey(evidence.actor));
    check(typeof evidence.pool === "string" && /^G[A-Z2-7]{55}$/.test(evidence.pool) && StrKey.isValidEd25519PublicKey(evidence.pool));
    check(typeof evidence.evidence_hash === "string" && /^[0-9a-f]{64}$/.test(evidence.evidence_hash));
    check(Array.isArray(evidence.entries) && evidence.entry_count === evidence.entries.length);
    const gross = new Map<string, { asset: PrincipalRow["asset"]; amount: bigint }>();
    for (const row of grossInput.grossPrincipalStroops) {
      check(object(row) && Object.keys(row).length === 2);
      const asset = assetOf(row.asset);
      check(!gross.has(asset.key));
      gross.set(asset.key, { asset: stripKey(asset), amount: stroops(row.stroops) });
    }
    const discharged = new Map<string, bigint>();
    for (const entry of evidence.entries) {
      check(object(entry) && Object.keys(entry).length === 8);
      const payment = entry.payment, allocation = entry.allocation;
      check(object(payment) && Object.keys(payment).length === 2 &&
        typeof payment.transaction_hash === "string" && /^[0-9a-f]{64}$/.test(payment.transaction_hash) &&
        typeof payment.operation_id === "string" && uint64.test(payment.operation_id) && BigInt(payment.operation_id) <= 18446744073709551615n);
      check(object(allocation) && Object.keys(allocation).length === 4);
      const asset = assetOf(allocation.asset);
      const amount = stroops(allocation.amount_stroops, true);
      check(typeof allocation.beneficiary === "string" && /^G[A-Z2-7]{55}$/.test(allocation.beneficiary) &&
        StrKey.isValidEd25519PublicKey(allocation.beneficiary));
      check(typeof allocation.deadline === "number" && Number.isSafeInteger(allocation.deadline) && allocation.deadline >= 0);
      // A discharge is only valid against a declared gross asset; unknown
      // assets and amounts beyond gross fail closed.
      check(gross.has(asset.key));
      const prior = discharged.get(asset.key) ?? 0n;
      const next = prior + amount;
      check(next <= gross.get(asset.key)!.amount);
      discharged.set(asset.key, next);
    }
    const rows = [...gross.entries()]
      .sort(([a], [b]) => a === "native" ? (b === "native" ? 0 : -1) : b === "native" ? 1 : (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, { asset, amount }]) => {
        const d = discharged.get(key) ?? 0n, net = amount - d;
        check(net >= 0n && net <= MAX);
        return Object.freeze({ asset, grossStroops: String(amount), dischargedStroops: String(d), netStroops: String(net) });
      });
    return Object.freeze(rows);
  } catch {
    throw unavailable();
  }
}
function stripKey(asset: PrincipalRow["asset"] & { key: string }): PrincipalRow["asset"] {
  if (asset.type === "native") return { type: "native" };
  return { type: "issued", code: asset.code, issuer: asset.issuer };
}
