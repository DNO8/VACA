import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";
import { CustodyDatabase } from "./adapters.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type DTO = Record<string, unknown>;
export interface AutomaticSignedTransactionScope {
  readonly namespace: string;
  readonly pool: string;
  readonly actor: string;
  readonly requestId: string;
}
export interface AutomaticSignedTransactionLookup {
  readonly kind: "d1_automatic_signed_transaction_lookup";
  readonly revision: 1;
  readonly request_id: string;
  readonly namespace: string;
  readonly network: "TESTNET";
  readonly pool: string;
  readonly transaction: Readonly<DTO> | null;
}
const unavailable = () => new CustodyError("automatic_signed_transaction_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const xdrShape = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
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
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}

/** Historical automatic signed-transaction evidence only: never signing,
 * freshness or claim authority. Single RPC, no retries. */
export async function readAutomaticSignedTransaction(
  client: Client, scope: AutomaticSignedTransactionScope
): Promise<Readonly<AutomaticSignedTransactionLookup>> {
  try {
    check(typeof scope.namespace === "string" && uuid.test(scope.namespace));
    check(typeof scope.requestId === "string" && uuid.test(scope.requestId));
    check(typeof scope.pool === "string" && /^G[A-Z2-7]{55}$/.test(scope.pool) && StrKey.isValidEd25519PublicKey(scope.pool));
    check(typeof scope.actor === "string" && /^G[A-Z2-7]{55}$/.test(scope.actor) && StrKey.isValidEd25519PublicKey(scope.actor));
    const reply = copy(await client.rpc("d1_load_automatic_signed_transaction", {
      p_request_id: scope.requestId, p_actor: scope.actor }));
    check(object(reply) && Object.hasOwn(reply, "data") && Object.hasOwn(reply, "error"));
    if (reply.error !== null) throw unavailable();
    const envelope = reply.data;
    check(object(envelope) && Object.keys(envelope).length === 7 &&
      envelope.kind === "d1_automatic_signed_transaction_lookup" && envelope.revision === 1 &&
      envelope.request_id === scope.requestId && envelope.namespace === scope.namespace &&
      envelope.network === "TESTNET" && envelope.pool === scope.pool);
    if (envelope.transaction === null) return freeze(envelope as unknown as AutomaticSignedTransactionLookup);
    const transaction = envelope.transaction;
    check(object(transaction) && Object.keys(transaction).length === 12 &&
      transaction.kind === "d1_automatic_signed_transaction_journal" && transaction.revision === 1 &&
      transaction.request_id === scope.requestId && transaction.namespace === scope.namespace &&
      transaction.network === "TESTNET" && transaction.pool === scope.pool &&
      typeof transaction.authorized_by === "string" && /^G[A-Z2-7]{55}$/.test(transaction.authorized_by) &&
      StrKey.isValidEd25519PublicKey(transaction.authorized_by) &&
      typeof transaction.transaction_hash === "string" && digest.test(transaction.transaction_hash) &&
      typeof transaction.snapshot_hash === "string" && digest.test(transaction.snapshot_hash) &&
      typeof transaction.envelope_hash === "string" && digest.test(transaction.envelope_hash) &&
      typeof transaction.signed_xdr === "string" && transaction.signed_xdr.length > 0 &&
      transaction.signed_xdr.length <= 65536 && xdrShape.test(transaction.signed_xdr) &&
      object(transaction.reservation));
    return freeze(envelope as unknown as AutomaticSignedTransactionLookup);
  } catch {
    throw unavailable();
  }
}
