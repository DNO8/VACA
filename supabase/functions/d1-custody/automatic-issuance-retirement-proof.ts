import { hash, Networks, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import type { AutomaticIssuanceServiceContext } from "./automatic-issuance-rpc.ts";
import { HorizonDiscoverySource, type PoolAccountObservation } from "./discovery-source.ts";
import { CustodyError } from "./handler.ts";
import { parseInitialIssuanceOutcome } from "./initial-issuance-outcome.ts";

export type AutomaticIssuanceRetirementProof = Readonly<
  Pick<PoolAccountObservation, "pool" | "networkPassphrase" | "sequence" | "lastModifiedLedger"> & {
    namespace: string;
    anchor: Readonly<PoolAccountObservation["anchor"]>;
  }
>;
export interface AutomaticIssuanceRetirementDependencies {
  // Internal receipt bodies, not lookup wrappers. Only null denotes a missing row.
  readonly loadJournals: (scope: AutomaticIssuanceServiceContext) => Promise<{ signed: unknown; attempt: unknown; outcome: unknown }>;
  readonly loadDiscoveryState: (scope: AutomaticIssuanceServiceContext) => Promise<unknown>;
  readonly source?: Pick<HorizonDiscoverySource, "readAccountAtCheckpoint">;
  readonly now: () => number;
  readonly verifyOutcome?: typeof parseInitialIssuanceOutcome;
}

type Data = Record<string, unknown>;
const unavailable = () => new CustodyError("automatic_issuance_retirement_proof_unavailable", 503);
class NotReady extends CustodyError {
  constructor(state: "pending" | "unknown" | "failed") { super(`automatic_issuance_retirement_${state}`, 409); }
}
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): Data {
  check(value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
  return value as Data;
}
function exact(value: unknown, keys: string): Data {
  const dto = object(value); check(Object.keys(dto).sort().join(",") === keys); return dto;
}
// Bound and detach stored DTOs before another port can change them. Do not invoke
// accessors or serialization hooks, or normalize the observation before comparison.
function snapshot(input: unknown): unknown {
  let budget = 2097152, nodes = 0;
  function visit(value: unknown, depth: number): unknown {
    check(++nodes <= 20000 && depth <= 40);
    if (typeof value === "string") { check((budget -= value.length) >= 0); return value; }
    if (value === null || typeof value === "boolean" || Number.isSafeInteger(value)) return value;
    check(value !== null && typeof value === "object");
    const array = Array.isArray(value), keys = Reflect.ownKeys(value);
    check(keys.length <= 20000 && Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
    const get = (key: PropertyKey) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      check(typeof key === "string" && (budget -= key.length) >= 0 && d?.enumerable && "value" in d);
      return visit(d.value, depth + 1);
    };
    if (array) {
      check(keys.length === value.length + 1);
      return Object.freeze(Array.from({ length: value.length }, (_, i) => get(String(i))));
    }
    return Object.freeze(Object.fromEntries(keys.map(key => [key, get(key)])));
  }
  return visit(input, 0);
}
function dataFields<T extends object, K extends keyof T & string>(value: T, keys: K[]): Pick<T, K> {
  const dto = object(value);
  return Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(dto, key);
    check(descriptor?.enumerable && "value" in descriptor);
    return [key, descriptor.value];
  })) as Pick<T, K>;
}
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a), bk = Object.keys(b), left = a as Data, right = b as Data;
  return ak.length === bk.length && ak.every(key => Object.hasOwn(right, key) && same(left[key], right[key]));
}
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const digest = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const address = (v: unknown) => typeof v === "string" && StrKey.isValidEd25519PublicKey(v);
const epochMax = 253402300799;
function uint(v: unknown, min: number, max: number): asserts v is number {
  check(typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max);
}
function decimal(v: unknown, max = 9223372036854775807n): bigint {
  check(typeof v === "string" && /^(0|[1-9][0-9]{0,19})$/.test(v));
  const parsed = BigInt(v); check(parsed <= max); return parsed;
}

/** Trusted post-auth composition only. The returned operation takes no external proof or identity. */
export function createAutomaticIssuanceRetirementProof(
  { actor, namespace, pool, request_id }: AutomaticIssuanceServiceContext, deps: AutomaticIssuanceRetirementDependencies,
): () => Promise<AutomaticIssuanceRetirementProof> {
  check(address(actor) && address(pool) && uuid(namespace) && uuid(request_id));
  const scope = Object.freeze({ actor, namespace, pool, request_id });
  const loadJournals = deps.loadJournals.bind(deps), loadState = deps.loadDiscoveryState.bind(deps), now = deps.now.bind(deps);
  const verify = deps.verifyOutcome ?? parseInitialIssuanceOutcome;
  const source = deps.source ?? new HorizonDiscoverySource(), read = source.readAccountAtCheckpoint.bind(source);
  const bound = (value: unknown, kind: string, size: number, request = true): Data => {
    const dto = object(value);
    check(Object.keys(dto).length === size && dto.kind === kind && dto.revision === 1 && dto.network === "TESTNET" &&
      dto.namespace === namespace && dto.pool === pool && (!request || dto.request_id === request_id));
    return dto;
  };
  const journal = (value: unknown, kind: string, size: number) => {
    const dto = bound(value, kind, size);
    // Original row actors can differ from one another and from the current service actor.
    check(address(dto.authorized_by) && digest(dto.transaction_hash) && digest(dto.envelope_hash));
    return dto;
  };
  return async () => {
    try {
      const { signed, attempt, outcome } = exact(snapshot(await loadJournals(scope)), "attempt,outcome,signed");
      if (signed === null) {
        check(attempt === null && outcome === null); throw new NotReady("pending");
      }
      const automatic = object(signed).kind === "d1_automatic_signed_transaction_journal";
      const saved = journal(signed, automatic ? "d1_automatic_signed_transaction_journal" : "d1_signed_transaction_journal", 12);
      const { transaction_hash, envelope_hash, signed_xdr } = saved;
      check(typeof signed_xdr === "string" && signed_xdr.length > 0 && signed_xdr.length <= 65536 &&
        digest(saved.snapshot_hash) && hash(Buffer.from(signed_xdr, "base64")).toString("hex") === envelope_hash);
      const reservation = bound(saved.reservation, "d1_issuance_sequence_reservation", 9);
      const intent = bound(reservation.intent, "d1_issuance_request_intent", 8);
      const input = object(intent.preparation_input), prepared = object(intent.preparation);
      check(input.request_id === request_id && object(input.payment).pool === pool &&
        prepared.revision === 1 && prepared.state === "allocated" && prepared.request_id === request_id);
      object(prepared.allocation);
      const used = decimal(reservation.transaction_sequence);
      check(used === decimal(reservation.observed_account_sequence) + 1n);
      if (attempt === null) { check(outcome === null); throw new NotReady("pending"); }
      const a = journal(attempt, automatic ? "d1_automatic_submission_attempt" : "d1_submission_attempt", 13);
      check(uuid(a.attempt_id) && digest(a.snapshot_hash) && a.transaction_hash === transaction_hash &&
        a.envelope_hash === envelope_hash && same(reservation, a.reservation));
      uint(a.claimed_at, 0, epochMax);
      if (outcome === null) throw new NotReady("unknown");
      const receipt = journal(outcome, "d1_issuance_outcome_journal", 12);
      check(receipt.attempt_id === a.attempt_id && receipt.transaction_hash === transaction_hash &&
        receipt.envelope_hash === envelope_hash && digest(receipt.outcome_hash));
      const stored = object(receipt.observed_outcome), obs = object(stored.observation), raw = object(obs.raw);
      const parsed = verify(pool, signed_xdr, { context: obs.context, transaction: raw.transaction, ledger: raw.ledger });
      check(same(stored, parsed));
      const inclusion = parsed.observation;
      const { ledger, ledgerHash, closedAt: includedAt, context } = inclusion;
      check(inclusion.network === "TESTNET" && inclusion.source === pool && inclusion.feePayer === pool && context.pool === pool &&
        inclusion.sequence === reservation.transaction_sequence && inclusion.transactionHash === transaction_hash &&
        inclusion.envelopeXdr === signed_xdr && inclusion.outcome === parsed.outcome && digest(ledgerHash));
      if (parsed.outcome === "failed") { check(parsed.claimableBalanceId === null); throw new NotReady("failed"); }
      check(parsed.outcome === "success" && /^00000000[0-9a-f]{64}$/.test(parsed.claimableBalanceId));
      uint(ledger, 1, 4294967295); uint(includedAt, 0, epochMax);
      const historicalFirst = context.firstLedger;

      const state = bound(snapshot(await loadState(scope)), "d1_discovery_state", 8, false);
      const firstLedger = state.first_ledger;
      uint(firstLedger, 1, ledger); check(state.coverage_complete === true && firstLedger === historicalFirst);
      const { cursor, through_ledger, ledger_hash, closed_at } = exact(state.checkpoint, "closed_at,cursor,ledger_hash,through_ledger");
      uint(through_ledger, firstLedger, 4294967295); uint(closed_at, 0, epochMax);
      check(typeof cursor === "string" && decimal(cursor, 18446744073709551615n) >> 32n <= BigInt(through_ledger) &&
        typeof ledger_hash === "string" && digest(ledger_hash));
      const checkpoint = Object.freeze({ cursor, through_ledger, ledger_hash, closed_at });
      const account = dataFields(await read(Object.freeze({ pool, firstLedger, checkpoint })),
        ["pool", "networkPassphrase", "sequence", "lastModifiedLedger", "anchor"]);
      const { networkPassphrase, sequence, lastModifiedLedger } = account;
      const { sequence: head, hash: headHash, closedAt } = dataFields(account.anchor, ["sequence", "hash", "closedAt"]);
      check(account.pool === pool && networkPassphrase === Networks.TESTNET && head === through_ledger &&
        headHash === ledger_hash && closedAt === closed_at && head > ledger && closedAt >= includedAt);
      uint(lastModifiedLedger, ledger, head);
      check(decimal(sequence) >= used);
      // Check after the reader; no prior donation deadline or synthetic proof timestamps.
      const current = now();
      check(typeof current === "number" && current >= 0 && current <= epochMax && current < closedAt + 30 && closedAt <= current + 2);
      return Object.freeze({ namespace, pool, networkPassphrase,
        anchor: Object.freeze({ sequence: head, hash: headHash, closedAt }), sequence, lastModifiedLedger });
    } catch (error) {
      if (error instanceof NotReady) throw error;
      throw unavailable();
    }
  };
}
