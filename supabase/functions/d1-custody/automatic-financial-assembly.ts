import { Networks, StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";
import { CustodyDatabase } from "./adapters.ts";
import { deriveGrossPrincipalByAsset, type GrossHistoryRecord, type GrossPrincipalRow } from "./automatic-gross-principal.ts";
import { calculateAutomaticPrincipalByAsset } from "./automatic-principal-calculator.ts";
import { deriveAutomaticFeeHolds } from "./automatic-fee-holds.ts";
import { assembleAutomaticBudget, type AutomaticBudgetAccount } from "./automatic-budget.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type DTO = Record<string, unknown>;
export interface AutomaticAssemblyScope {
  readonly namespace: string;
  readonly pool: string;
  readonly actor: string;
  readonly requestId: string;
}
export interface AutomaticAssemblyInputs {
  /** Trusted host-supplied facts from canonical readers, validated shape-only here. */
  readonly preparation: DTO;
  readonly unsigned: { readonly transactionHash: string; readonly reservation: DTO };
  readonly feeCommitments: DTO[];
  readonly historyState: DTO;
  readonly creditState: DTO;
  readonly evidence: DTO;
  readonly creation: DTO;
  readonly account: AutomaticBudgetAccount & { readonly anchor: DTO; readonly sequence: string; readonly lastModifiedLedger: number };
  /** Complete canonical history records (already classified incoming payments). */
  readonly historyRecords: readonly GrossHistoryRecord[];
  /** Validated operating-credit exclusions for gross derivation. */
  readonly operatingCreditExclusions: readonly { readonly amountStroops: string }[];
  /** Out-of-band money totals (historyState/creditState pass to 072 byte-exact
   *  WITHOUT these extra keys; the totals ride separately like the legacy path). */
  readonly approvedOperatingCreditStroops: string;
  readonly confirmedPoolFeesSpentStroops: string;
  readonly observedAt: number;
  readonly expiresAt: number;
}
export interface AutomaticSigningAssemblyInputs extends Omit<AutomaticAssemblyInputs, "historyRecords" | "operatingCreditExclusions"> {
  /** Derived by the processor from validated XDR history and joined credit/evidence inventories. */
  readonly grossPrincipal: readonly GrossPrincipalRow[];
  readonly unissuedRefundOperationIds: readonly string[];
}

type RecordedSnapshot = Readonly<{ snapshot: DTO; receipt: DTO; snapshotHash: string }>;
const unavailable = () => new CustodyError("automatic_financial_assembly_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
function copy<T>(value: T): T {
  const seen = new Set<object>(); let nodes = 0, characters = 0;
  function visit(v: unknown, depth: number) {
    check(++nodes <= 20000 && depth <= 40);
    if (typeof v === "string") { check((characters += v.length) <= 2097152); return; }
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") { check(Number.isFinite(v)); return; }
    check(typeof v === "object" && v !== null && !seen.has(v)); seen.add(v as object);
    check(Object.getPrototypeOf(v) === (Array.isArray(v) ? Array.prototype : Object.prototype) || Object.getPrototypeOf(v) === null);
    check(Object.getOwnPropertySymbols(v).length === 0);
    if (Array.isArray(v)) check(v.length <= 20000 && Object.keys(v).length === v.length && Object.keys(v).every((k, i) => k === String(i)));
    const descriptors = Object.getOwnPropertyDescriptors(v);
    check(Object.keys(descriptors).length === Object.keys(v).length + (Array.isArray(v) ? 1 : 0));
    for (const [k, d] of Object.entries(descriptors)) {
      check(!d.get && !d.set);
      if (Array.isArray(v) && k === "length") continue;
      check(d.enumerable && (characters += k.length) <= 2097152);
      visit(d.value, depth + 1);
    }
  }
  visit(value, 0);
  const text = JSON.stringify(value);
  check(new TextEncoder().encode(text).length <= 2097152);
  return JSON.parse(text);
}

/** Trusted composition: assembles the 21-key automatic financial snapshot from
 * canonical reader outputs and the T34 calculator chain, then persists it via
 * the service actor's private SQL validators (072). SQL owns provenance,
 * shape, arithmetic and clock checks; the host owns trusted inputs. */
export async function assembleAndRecordAutomaticSnapshot(
  client: Client, scope: AutomaticAssemblyScope, inputs: AutomaticAssemblyInputs
): Promise<RecordedSnapshot> {
  return assembleAndPersist(client, scope, inputs, () => {
    const records = copy(inputs.historyRecords), exclusions = copy(inputs.operatingCreditExclusions);
    return () => ({ grossRows: deriveGrossPrincipalByAsset(records, exclusions) });
  });
}

/** Record A using the live 072 entry point; validate both detached acknowledgement layers. */
export function assembleAndRecordAutomaticSigningSnapshot(
  client: Client, scope: AutomaticAssemblyScope, inputs: AutomaticSigningAssemblyInputs,
): Promise<RecordedSnapshot> {
  return assembleAndPersist(client, scope, inputs, () => {
    const grossRows = copy(inputs.grossPrincipal), unissuedIds = copy(inputs.unissuedRefundOperationIds);
    return () => ({ grossRows, unissuedIds });
  }, validateFreshObservation);
}

async function assembleAndPersist(
  client: Client, scope: AutomaticAssemblyScope,
  inputs: Omit<AutomaticAssemblyInputs, "historyRecords" | "operatingCreditExclusions">,
  detachPrincipalInput: () => () => { grossRows: readonly GrossPrincipalRow[]; unissuedIds?: readonly string[] },
  fresh?: typeof validateFreshObservation,
): Promise<RecordedSnapshot> {
  let denied = false;
  try {
    check(uuid.test(scope.namespace) && uuid.test(scope.requestId));
    check(/^[A-Z2-7]{55}$/.test(scope.pool.slice(1)) && /^G/.test(scope.pool) && StrKey.isValidEd25519PublicKey(scope.pool));
    check(/^G[A-Z2-7]{55}$/.test(scope.actor) && StrKey.isValidEd25519PublicKey(scope.actor));
    check(Number.isSafeInteger(inputs.observedAt) && inputs.observedAt >= 0);
    check(Number.isSafeInteger(inputs.expiresAt) && inputs.expiresAt > inputs.observedAt && inputs.expiresAt - inputs.observedAt <= 30);
    const rpc = async (name: string, parameters: Record<string, unknown>): Promise<DTO> => {
      const reply = copy(await client.rpc(name, parameters));
      check(object(reply) && Object.hasOwn(reply, "data") && Object.hasOwn(reply, "error"));
      if (reply.error !== null) {
        if (reply.data === null && object(reply.error) && reply.error.code === "42501" && reply.error.message === "unauthorized_issuance_service_scope") denied = true;
        throw unavailable();
      }
      check(object(reply.data));
      return reply.data;
    };
    // Trusted inputs must be shape-safe detached copies before assembly.
    const preparation = copy(inputs.preparation), unsigned = copy(inputs.unsigned),
      feeCommitments = copy(inputs.feeCommitments), historyState = copy(inputs.historyState),
      creditState = copy(inputs.creditState), evidence = copy(inputs.evidence),
      creation = copy(inputs.creation), account = copy(inputs.account);
    const derivePrincipalInput = detachPrincipalInput();
    check(object(unsigned) && typeof unsigned.transactionHash === "string" && digest.test(unsigned.transactionHash) && object(unsigned.reservation));
    check(Array.isArray(feeCommitments) && feeCommitments.every(object));
    check(object(historyState) && object(creditState) && object(evidence) && object(creation) && object(account));
    check(object(account.anchor) && typeof account.sequence === "string" && Number.isSafeInteger(account.lastModifiedLedger));
    // T34 chain: gross → principal → fee holds → budget.
    const { grossRows, unissuedIds } = derivePrincipalInput();
    const principalRows = await calculateAutomaticPrincipalByAsset(evidence, { grossPrincipalStroops: [...grossRows] });
    const feeHolds = await deriveAutomaticFeeHolds({
      evidence, currentRequestId: scope.requestId, commitments: feeCommitments,
      accountBaseFee: account.baseFee,
      approvedOperatingCreditStroops: canonicalStroops(inputs.approvedOperatingCreditStroops),
      actualPoolFeesStroops: canonicalStroops(inputs.confirmedPoolFeesSpentStroops),
    });
    const fees = unissuedIds === undefined ? feeHolds : {
      ...feeHolds, unissuedRefundOperationIds: [...unissuedIds],
      unissuedRefundHoldStroops: (BigInt(unissuedIds.length) * BigInt(account.baseFee)).toString(),
    };
    const budget = assembleAutomaticBudget({ principal: principalRows, fees, account });
    const snapshot: DTO = { kind: "d1_automatic_financial_snapshot", revision: 1,
      namespace: scope.namespace, network: "TESTNET", pool: scope.pool,
      requestId: scope.requestId, actor: scope.actor,
      anchor: evidence.anchor, observedAt: inputs.observedAt, expiresAt: inputs.expiresAt,
      preparation, unsigned, feeInventory: feeCommitments,
      historyState, creditState, creation,
      account: { pool: scope.pool, networkPassphrase: Networks.TESTNET,
        anchor: account.anchor, baseFee: account.baseFee, baseReserve: account.baseReserve,
        sequence: account.sequence, lastModifiedLedger: account.lastModifiedLedger,
        native: account.native, issuedBalances: account.issuedBalances, account: account.account },
      successorEvidence: { revision: 1, evidenceHash: evidence.evidence_hash, entryCount: evidence.entry_count },
      principalByAsset: principalRows, fees, budget };
    const entryCount = evidence.entry_count;
    check(object(evidence.anchor) && typeof evidence.evidence_hash === "string" && digest.test(evidence.evidence_hash)
      && typeof entryCount === "number" && Number.isSafeInteger(entryCount) && entryCount >= 0);
    const reply = await rpc(fresh ? "d1_record_fresh_automatic_financial_observation" : "d1_record_automatic_financial_observation",
      { p_request_id: scope.requestId, p_actor: scope.actor, p_snapshot: fresh ? copy(snapshot) : snapshot });
    const receipt = fresh ? fresh(reply, scope, snapshot, unsigned.transactionHash) : reply;
    check(object(receipt) && Object.keys(receipt).length === 10 &&
      receipt.kind === "d1_automatic_financial_observation" && receipt.revision === 1 &&
      receipt.request_id === scope.requestId && receipt.namespace === scope.namespace &&
      receipt.network === "TESTNET" && receipt.pool === scope.pool &&
      typeof receipt.snapshot_hash === "string" && digest.test(receipt.snapshot_hash));
    return Object.freeze({ snapshot, receipt, snapshotHash: receipt.snapshot_hash as string });
  } catch {
    if (denied) throw new CustodyError("unauthorized_issuance_service_scope", 403);
    throw unavailable();
  }
}
// Both values are bounded detached JSON; object key order is not part of JSONB equality.
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  return object(a) && object(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b, k) && sameJson(a[k], b[k]));
}

function validateFreshObservation(reply: DTO, scope: AutomaticAssemblyScope, snapshot: DTO, transactionHash: string): DTO {
  const { observation, validated_at, expires_at, snapshot_hash } = reply;
  const { observedAt, expiresAt, anchor } = snapshot;
  check(object(observation) && object(anchor) && typeof observedAt === "number" && typeof expiresAt === "number" &&
    typeof anchor.closedAt === "number" && typeof validated_at === "number" && Number.isSafeInteger(validated_at) &&
    validated_at >= 0 && validated_at + 2 >= observedAt && validated_at + 2 >= anchor.closedAt &&
    expires_at === expiresAt && validated_at < expiresAt);
  check(typeof snapshot_hash === "string" && digest.test(snapshot_hash));
  const binding = { revision: 1, request_id: scope.requestId, namespace: scope.namespace, network: "TESTNET",
    pool: scope.pool, authorized_by: scope.actor, transaction_hash: transactionHash, snapshot_hash };
  check(sameJson(observation, { ...binding, kind: "d1_automatic_financial_observation", snapshot }));
  check(sameJson(reply, { ...binding, kind: "d1_fresh_automatic_financial_observation", observation, validated_at, expires_at }));
  return observation;
}

function canonicalStroops(value: unknown): string {
  // Fail closed: a missing or non-canonical money fact is never fabricated
  // as zero — a silent zero would overstate the team cap (fail-open).
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value));
  return value;
}
