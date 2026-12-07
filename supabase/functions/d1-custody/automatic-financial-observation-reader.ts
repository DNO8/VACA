import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";
import { CustodyDatabase } from "./adapters.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type DTO = Record<string, unknown>;
const unavailable = () => new CustodyError("automatic_financial_observation_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
export interface AutomaticFinancialObservationScope {
  readonly namespace: string;
  readonly pool: string;
  readonly actor: string;
  readonly requestId: string;
  readonly snapshotHash: string;
}
export interface AutomaticFinancialObservationLookup {
  readonly kind: "d1_automatic_financial_observation_lookup";
  readonly revision: 1;
  readonly request_id: string;
  readonly namespace: string;
  readonly network: "TESTNET";
  readonly pool: string;
  readonly transaction_hash: string;
  readonly snapshot_hash: string;
  readonly observation: Readonly<DTO>;
}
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

/** Historical automatic financial evidence only: never freshness, signing or claim authority. No retries. */
export async function readAutomaticFinancialObservation(
  client: Client, scope: AutomaticFinancialObservationScope
): Promise<Readonly<AutomaticFinancialObservationLookup>> {
  try {
    check(typeof scope.namespace === "string" && uuid.test(scope.namespace));
    check(typeof scope.requestId === "string" && uuid.test(scope.requestId));
    check(typeof scope.snapshotHash === "string" && digest.test(scope.snapshotHash));
    check(typeof scope.pool === "string" && /^G[A-Z2-7]{55}$/.test(scope.pool) && StrKey.isValidEd25519PublicKey(scope.pool));
    check(typeof scope.actor === "string" && /^G[A-Z2-7]{55}$/.test(scope.actor) && StrKey.isValidEd25519PublicKey(scope.actor));
    const reply = copy(await client.rpc("d1_load_automatic_financial_observation", {
      p_request_id: scope.requestId, p_actor: scope.actor, p_snapshot_hash: scope.snapshotHash }));
    check(object(reply) && Object.hasOwn(reply, "data") && Object.hasOwn(reply, "error"));
    if (reply.error !== null) throw unavailable();
    const envelope = reply.data;
    check(object(envelope) && Object.keys(envelope).length === 9 &&
      envelope.kind === "d1_automatic_financial_observation_lookup" && envelope.revision === 1 &&
      envelope.request_id === scope.requestId && envelope.namespace === scope.namespace &&
      envelope.network === "TESTNET" && envelope.pool === scope.pool &&
      typeof envelope.transaction_hash === "string" && digest.test(envelope.transaction_hash) &&
      envelope.snapshot_hash === scope.snapshotHash);
    const observation = envelope.observation;
    check(object(observation) && Object.keys(observation).length === 10 &&
      observation.kind === "d1_automatic_financial_observation" && observation.revision === 1 &&
      observation.request_id === scope.requestId && observation.namespace === scope.namespace &&
      observation.network === "TESTNET" && observation.pool === scope.pool &&
      observation.transaction_hash === envelope.transaction_hash &&
      observation.snapshot_hash === scope.snapshotHash &&
      typeof observation.authorized_by === "string" && /^G[A-Z2-7]{55}$/.test(observation.authorized_by) &&
      StrKey.isValidEd25519PublicKey(observation.authorized_by));
    const snapshot = observation.snapshot;
    check(object(snapshot) && Object.keys(snapshot).length === 21 &&
      snapshot.kind === "d1_automatic_financial_snapshot" && snapshot.revision === 1 &&
      snapshot.namespace === scope.namespace && snapshot.network === "TESTNET" &&
      snapshot.pool === scope.pool && snapshot.requestId === scope.requestId &&
      snapshot.actor === observation.authorized_by);
    return freeze(envelope as unknown as AutomaticFinancialObservationLookup);
  } catch {
    throw unavailable();
  }
}
