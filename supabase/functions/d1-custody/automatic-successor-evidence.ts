import { StrKey } from "@stellar/stellar-sdk";
import type { CustodyDatabase } from "./adapters.ts";
import type { AutomaticIssuanceServiceContext } from "./automatic-issuance-rpc.ts";
import { CustodyError, type Preparation } from "./handler.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
const kind = "d1_automatic_successor_evidence";
const denied = "unauthorized_issuance_service_scope";
const unavailable = () => new CustodyError("automatic_successor_evidence_unavailable", 503);
const invalid = () => new CustodyError("invalid_request", 400);
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const uint32 = 4294967295, int64 = 9223372036854775807n, uint64 = 18446744073709551615n;
const maxCount = 1000, maxBytes = 1048576;

function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function plain(value: unknown): asserts value is object {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  const prototype = Object.getPrototypeOf(value);
  check(prototype === Object.prototype || prototype === null);
}
function field(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  check(d?.enumerable && Object.hasOwn(d, "value"));
  return d.value;
}
function exact<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  plain(value); check(Reflect.ownKeys(value).length === keys.length);
  return Object.fromEntries(keys.map(key => [key, field(value, key)])) as Record<K, unknown>;
}
function text(value: unknown, pattern: RegExp): string {
  check(typeof value === "string" && pattern.test(value)); return value;
}
function address(value: unknown): string {
  const key = text(value, /^G[A-Z2-7]{55}$/); check(StrKey.isValidEd25519PublicKey(key)); return key;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max);
  return value;
}
function decimal(value: unknown, max = int64, min = 1n): string {
  const s = text(value, /^(0|[1-9][0-9]{0,19})$/), n = BigInt(s);
  check(n >= min && n <= max); return s;
}
function checkpoint(value: unknown) {
  const { sequence, hash, closedAt } = exact(value, ["sequence", "hash", "closedAt"]);
  return Object.freeze({ sequence: integer(sequence, 1, uint32), hash: text(hash, digest), closedAt: integer(closedAt) });
}
function asset(value: unknown): Readonly<Preparation["request"]["asset"]> {
  plain(value);
  if (field(value, "type") === "native") {
    check(exact(value, ["type"]).type === "native");
    return Object.freeze({ type: "native" });
  }
  const fields = exact(value, ["type", "code", "issuer"]);
  check(fields.type === "issued");
  return Object.freeze({ type: "issued", code: text(fields.code, /^[A-Za-z0-9]{1,12}$/), issuer: address(fields.issuer) });
}
function prior(value: unknown) {
  const e = exact(value, ["request_id", "actor", "payment", "allocation", "issuance", "inclusion", "retirement", "future_refund_fee_stroops"]);
  const p = exact(e.payment, ["transaction_hash", "operation_id"]);
  const a = exact(e.allocation, ["asset", "amount_stroops", "beneficiary", "deadline"]);
  const i = exact(e.issuance, ["transaction_hash", "envelope_hash", "sequence", "attempt_id", "outcome_hash", "claimable_balance_id"]);
  const r = exact(e.retirement, ["sequence", "hash", "closedAt", "account_sequence", "last_modified_ledger"]);
  return Object.freeze({
    request_id: text(e.request_id, uuid), actor: address(e.actor),
    payment: Object.freeze({ transaction_hash: text(p.transaction_hash, digest), operation_id: decimal(p.operation_id, uint64) }),
    allocation: Object.freeze({ asset: asset(a.asset), amount_stroops: decimal(a.amount_stroops),
      beneficiary: address(a.beneficiary), deadline: integer(a.deadline) }),
    issuance: Object.freeze({ transaction_hash: text(i.transaction_hash, digest), envelope_hash: text(i.envelope_hash, digest),
      sequence: decimal(i.sequence), attempt_id: text(i.attempt_id, uuid), outcome_hash: text(i.outcome_hash, digest),
      claimable_balance_id: text(i.claimable_balance_id, /^00000000[0-9a-f]{64}$/) }),
    inclusion: checkpoint(e.inclusion),
    retirement: Object.freeze({ sequence: integer(r.sequence, 1, uint32), hash: text(r.hash, digest),
      closedAt: integer(r.closedAt), account_sequence: decimal(r.account_sequence), last_modified_ledger: integer(r.last_modified_ledger, 1, uint32) }),
    future_refund_fee_stroops: decimal(e.future_refund_fee_stroops),
  });
}
// The detached schema contains only ASCII keys/strings and integers. Count compact JSON bytes
// without serializing any object (or invoking toJSON); this is not the PostgreSQL digest input.
function serializedBytes(value: unknown): number {
  if (Array.isArray(value)) return 2 + Math.max(value.length - 1, 0) + value.reduce((n, v) => n + serializedBytes(v), 0);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    return 2 + Math.max(entries.length - 1, 0) + entries.reduce((n, [k, v]) => n + k.length + 3 + serializedBytes(v), 0);
  }
  return JSON.stringify(value).length;
}
function decode(value: unknown, scope: AutomaticIssuanceServiceContext) {
  const d = exact(value, ["kind", "revision", "network", "actor", "namespace", "pool", "request_id", "anchor", "history", "entry_count", "evidence_hash", "entries"]);
  check(d.kind === kind && d.revision === 1 && d.network === "TESTNET" && d.actor === scope.actor &&
    d.namespace === scope.namespace && d.pool === scope.pool && d.request_id === scope.request_id);
  const anchor = checkpoint(d.anchor), h = exact(d.history, ["first_ledger", "cursor", "page_count", "record_count"]);
  const history = Object.freeze({ first_ledger: integer(h.first_ledger, 1, anchor.sequence), cursor: decimal(h.cursor, uint64, 0n),
    page_count: integer(h.page_count), record_count: integer(h.record_count, 0, maxCount) });
  const cursor = BigInt(history.cursor), cursorLedger = Number(cursor >> 32n);
  check(history.page_count > 0 && history.record_count <= history.page_count * 100 &&
    (history.record_count === 0) === (cursor === 0n));
  // 024's transaction cursor has no operation bits, unlike the payment's operation token.
  check(cursor === 0n || ((cursor & 4095n) === 0n && ((cursor >> 12n) & 1048575n) > 0n &&
    cursorLedger >= history.first_ledger && cursorLedger <= anchor.sequence));
  const entry_count = integer(d.entry_count, 0, maxCount), evidence_hash = text(d.evidence_hash, digest);
  const raw = d.entries;
  check(entry_count <= history.record_count && Array.isArray(raw) && Object.getPrototypeOf(raw) === Array.prototype &&
    Object.getOwnPropertyDescriptor(raw, "length")?.value === entry_count && Reflect.ownKeys(raw).length === entry_count + 1);
  let previous = 0n;
  const identities = new Set<string>();
  const entries = Array.from({ length: entry_count }, (_, index) => {
    const e = prior(field(raw, String(index))), operation = BigInt(e.payment.operation_id), paymentLedger = Number(operation >> 32n);
    const { inclusion: i, retirement: r, issuance } = e;
    check(e.request_id !== scope.request_id && operation > previous && (operation & 4095n) > 0n &&
      ((operation >> 12n) & 1048575n) > 0n && paymentLedger >= history.first_ledger && paymentLedger <= i.sequence &&
      (operation >> 12n) <= (cursor >> 12n));
    check(i.sequence <= cursorLedger && i.sequence < r.sequence && r.sequence <= anchor.sequence &&
      i.closedAt <= r.closedAt && r.closedAt <= anchor.closedAt &&
      (r.sequence !== anchor.sequence || (r.hash === anchor.hash && r.closedAt === anchor.closedAt)) &&
      r.last_modified_ledger >= i.sequence && r.last_modified_ledger <= r.sequence &&
      BigInt(issuance.sequence) <= BigInt(r.account_sequence));
    for (const id of [`request:${e.request_id}`, `attempt:${issuance.attempt_id}`, `transaction:${issuance.transaction_hash}`,
      `sequence:${issuance.sequence}`, `balance:${issuance.claimable_balance_id}`]) {
      check(!identities.has(id)); identities.add(id);
    }
    previous = operation;
    return e;
  });
  const dto = Object.freeze({ kind, revision: 1 as const, network: "TESTNET" as const, ...scope, anchor, history,
    entry_count, evidence_hash, entries: Object.freeze(entries) });
  check(serializedBytes(dto) <= maxBytes);
  return dto;
}

export type AutomaticSuccessorEvidence = ReturnType<typeof decode>;

/** Bind a read capability after host authentication; SQL remains the authority on scope and evidence. */
export function createAutomaticSuccessorEvidence(
  scope: AutomaticIssuanceServiceContext, client: Client,
): () => Promise<AutomaticSuccessorEvidence> {
  let binding: AutomaticIssuanceServiceContext;
  try {
    const s = exact(scope, ["actor", "namespace", "pool", "request_id"]);
    binding = Object.freeze({ actor: address(s.actor), namespace: text(s.namespace, uuid),
      pool: address(s.pool), request_id: text(s.request_id, uuid) });
    check(binding.actor !== binding.pool);
  } catch { throw invalid(); }
  let rpc: Client["rpc"];
  try { rpc = client.rpc.bind(client); } catch { throw unavailable(); }
  const { actor, namespace, pool, request_id } = binding;
  return async (...input: []) => {
    if (input.length) throw invalid();
    let scopeDenied: boolean;
    try {
      const reply = await rpc("d1_load_automatic_successor_evidence", {
        p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id,
      });
      plain(reply);
      const data = field(reply, "data"), error = field(reply, "error");
      if (error === null) return decode(data, binding);
      check(data === null); plain(error);
      const code = field(error, "code"), message = field(error, "message");
      scopeDenied = code === "42501" && message === denied;
    } catch { throw unavailable(); }
    throw scopeDenied ? new CustodyError(denied, 403) : unavailable();
  };
}
