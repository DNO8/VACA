import { Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { CustodyError, type Preparation } from "./handler.ts";
import { validateUnsignedTransaction } from "./unsigned-transaction.ts";

type ObjectValue = Record<string, unknown>;
const unavailable = () => new CustodyError("issuance_fee_commitment_unavailable", 503);
function requireValid(v: unknown): asserts v { if (!v) throw unavailable(); }
function object(v: unknown): v is ObjectValue { return v !== null && typeof v === "object" && !Array.isArray(v); }
function uuid(v: unknown): v is string { return typeof v === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v); }
function positive(v: unknown): v is string { return typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n; }
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i]));
  return object(a) && object(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => Object.hasOwn(b, k) && same(a[k], b[k]));
}
function snapshot(v: unknown): unknown {
  const seen = new Set<object>(); let nodes = 0, characters = 0;
  function visit(x: unknown, depth: number) {
    requireValid(++nodes <= 20000 && depth <= 40);
    if (typeof x === "string") { requireValid((characters += x.length) <= 1048576); return; }
    if (x === null || typeof x === "boolean") return;
    if (typeof x === "number") { requireValid(Number.isFinite(x)); return; }
    requireValid(typeof x === "object" && x !== null && !seen.has(x)); seen.add(x);
    requireValid(Object.getPrototypeOf(x) === (Array.isArray(x) ? Array.prototype : Object.prototype) || Object.getPrototypeOf(x) === null);
    requireValid(Object.getOwnPropertySymbols(x).length === 0);
    if (Array.isArray(x)) requireValid(x.length <= 20000 && Object.keys(x).length === x.length && Object.keys(x).every((k, i) => k === String(i)));
    const descriptors = Object.getOwnPropertyDescriptors(x);
    requireValid(Object.keys(descriptors).length === Object.keys(x).length + (Array.isArray(x) ? 1 : 0));
    for (const [key, d] of Object.entries(descriptors)) {
      requireValid(!d.get && !d.set); if (Array.isArray(x) && key === "length") continue;
      requireValid(d.enumerable && (characters += key.length) <= 1048576); visit(d.value, depth + 1);
    }
  }
  visit(v, 0); const json = JSON.stringify(v); requireValid(new TextEncoder().encode(json).length <= 1048576); return JSON.parse(json);
}
interface RpcClient { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>; }
/** Trusted backend policy only; no wallet auth, current funding or signing authority. */
export class IssuanceFeeCommitmentDatabase {
  constructor(private readonly client: RpcClient, private readonly config: { pool: string; futureRefundFee(): string }) {}
  private async rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    let result: unknown;
    try { result = snapshot(await this.client.rpc(name, args)); } catch { throw unavailable(); }
    requireValid(object(result) && Object.hasOwn(result, "data") && Object.hasOwn(result, "error"));
    if (result.error !== null) {
      if (object(result.error) && result.error.code === "42501" && result.error.message === "unauthorized_admin_wallet") throw new CustodyError("unauthorized_admin_wallet", 403);
      throw unavailable();
    }
    return result.data;
  }
  async record(requestId: string, authenticatedAdmin: string): Promise<ObjectValue> {
    try { requireValid(uuid(requestId)); Keypair.fromPublicKey(authenticatedAdmin); Keypair.fromPublicKey(this.config.pool); } catch { throw unavailable(); }
    const args = { p_request_id: requestId, p_authorized_by: authenticatedAdmin };
    const lookup = await this.rpc("d1_load_issuance_fee_commitments", args);
    function bound(v: unknown, kind: string, id = requestId): v is ObjectValue {
      return object(v) && v.kind === kind && v.revision === 1 && v.request_id === id && uuid(v.namespace) && v.network === "TESTNET";
    }
    requireValid(bound(lookup, "d1_issuance_fee_commitment_lookup") && lookup.pool === this.config.pool && object(lookup.reservation));
    const unsigned = await this.rpc("d1_load_unsigned_transaction", args);
    requireValid(bound(unsigned, "d1_unsigned_transaction_lookup") && unsigned.namespace === lookup.namespace && unsigned.pool === lookup.pool && same(unsigned.reservation, lookup.reservation));
    const reservation = lookup.reservation, intent = reservation.intent, journal = unsigned.transaction;
    requireValid(bound(reservation, "d1_issuance_sequence_reservation") && reservation.namespace === lookup.namespace && reservation.pool === lookup.pool &&
      bound(intent, "d1_issuance_request_intent") && intent.namespace === lookup.namespace && intent.pool === lookup.pool && object(intent.preparation_input) &&
      intent.preparation_input.request_id === requestId && object(intent.preparation_input.payment) && intent.preparation_input.payment.pool === lookup.pool &&
      object(intent.preparation) && intent.preparation.revision === 1 && intent.preparation.state === "allocated" && intent.preparation.request_id === requestId && object(intent.preparation.allocation));
    const prepared = intent.preparation_input as unknown as Preparation;
    requireValid(bound(journal, "d1_unsigned_transaction_journal") && journal.namespace === lookup.namespace && journal.pool === lookup.pool &&
      same(journal.reservation, reservation) && object(prepared.request) && journal.deadline === prepared.request.deadline && journal.transaction_sequence === reservation.transaction_sequence);
    let fee: string;
    try {
      const valid = validateUnsignedTransaction({ prepared, pool: this.config.pool, networkPassphrase: Networks.TESTNET,
        observedSequence: reservation.observed_account_sequence as string, transactionSequence: reservation.transaction_sequence as string,
        unsignedXdr: journal.unsigned_xdr as string, expectedTransactionHash: journal.transaction_hash as string });
      const tx = TransactionBuilder.fromXDR(valid.unsignedXdr, Networks.TESTNET); requireValid(tx instanceof Transaction); fee = tx.fee;
    } catch { throw unavailable(); }
    const expected = (refund: string, authorizer: string) => ({ kind: "d1_issuance_fee_commitment", revision: 1, request_id: requestId, namespace: lookup.namespace,
      network: "TESTNET", pool: lookup.pool, authorized_by: authorizer, reservation, issuance_fee_stroops: fee, future_refund_fee_stroops: refund, deadline: prepared.request.deadline });
    function validateReceipt(v: unknown): asserts v is ObjectValue {
      requireValid(object(v) && positive(v.future_refund_fee_stroops) && positive(fee) && BigInt(fee) + BigInt(v.future_refund_fee_stroops) <= 9223372036854775807n);
      try { Keypair.fromPublicKey(v.authorized_by as string); } catch { throw unavailable(); }
      requireValid(same(v, expected(v.future_refund_fee_stroops, v.authorized_by as string)));
    }
    // SQL returns the complete ordered namespace inventory after retirement permits
    // another request. Validate it without treating prior receipts as funding or send authority.
    const inventoryNamespace = lookup.namespace, inventoryPool = lookup.pool;
    function validatePrior(v: ObjectValue, id: string) {
      const r = v.reservation;
      requireValid(bound(r, "d1_issuance_sequence_reservation", id) &&
        r.namespace === inventoryNamespace && r.pool === inventoryPool &&
        typeof r.observed_account_sequence === "string" && /^(0|[1-9][0-9]{0,18})$/.test(r.observed_account_sequence) &&
        positive(r.transaction_sequence) && BigInt(r.observed_account_sequence) + 1n === BigInt(r.transaction_sequence));
      const intent = r.intent;
      requireValid(bound(intent, "d1_issuance_request_intent", id) &&
        intent.namespace === inventoryNamespace && intent.pool === inventoryPool &&
        object(intent.preparation_input) && intent.preparation_input.request_id === v.request_id &&
        object(intent.preparation_input.payment) && intent.preparation_input.payment.pool === inventoryPool &&
        object(intent.preparation_input.request) && typeof v.deadline === "string" && Number.isFinite(Date.parse(v.deadline)) &&
        v.deadline === intent.preparation_input.request.deadline &&
        object(intent.preparation) && intent.preparation.revision === 1 && intent.preparation.state === "allocated" &&
        intent.preparation.request_id === v.request_id && object(intent.preparation.allocation));
      requireValid(positive(v.issuance_fee_stroops) && positive(v.future_refund_fee_stroops) &&
        BigInt(v.issuance_fee_stroops) + BigInt(v.future_refund_fee_stroops) <= 9223372036854775807n);
      try {
        const preparedBy = intent.preparation_input.authorized_by;
        requireValid(typeof v.authorized_by === "string" && typeof preparedBy === "string");
        Keypair.fromPublicKey(v.authorized_by); Keypair.fromPublicKey(preparedBy);
      } catch { throw unavailable(); }
      requireValid(same(v, { kind: "d1_issuance_fee_commitment", revision: 1, request_id: v.request_id,
        namespace: inventoryNamespace, network: "TESTNET", pool: inventoryPool, authorized_by: v.authorized_by,
        reservation: r, issuance_fee_stroops: v.issuance_fee_stroops,
        future_refund_fee_stroops: v.future_refund_fee_stroops, deadline: v.deadline }));
    }
    requireValid(Array.isArray(lookup.commitments) && lookup.commitments.length <= 1001);
    let previous = "", currentCount = 0;
    for (const row of lookup.commitments) {
      requireValid(object(row) && uuid(row.request_id) && row.request_id > previous &&
        bound(row, "d1_issuance_fee_commitment", row.request_id) && row.namespace === lookup.namespace && row.pool === lookup.pool);
      previous = row.request_id;
      if (row.request_id === requestId) {
        validateReceipt(row); requireValid(same(row, lookup.commitment)); currentCount++;
      } else validatePrior(row, row.request_id);
    }
    if (lookup.commitment !== null) {
      validateReceipt(lookup.commitment); requireValid(currentCount === 1); return lookup.commitment;
    }
    requireValid(currentCount === 0);
    let refund: string; try { refund = this.config.futureRefundFee(); } catch { throw unavailable(); }
    requireValid(positive(refund) && positive(fee) && BigInt(fee) + BigInt(refund) <= 9223372036854775807n);
    const saved = await this.rpc("d1_record_issuance_fee_commitment", { ...args, p_issuance_fee_stroops: fee, p_future_refund_fee_stroops: refund });
    validateReceipt(saved); requireValid(same(saved, expected(refund, authenticatedAdmin)));
    return saved; // One awaited save; no automatic retry, readback, replan or release.
  }
}
