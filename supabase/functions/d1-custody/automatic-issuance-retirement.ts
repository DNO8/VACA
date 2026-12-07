import { Networks, StrKey } from "@stellar/stellar-sdk";
import type { CustodyDatabase } from "./adapters.ts";
import { createAutomaticIssuanceRpc, type AutomaticIssuanceServiceContext } from "./automatic-issuance-rpc.ts";
import { createAutomaticIssuanceRetirementProof } from "./automatic-issuance-retirement-proof.ts";
import { HorizonDiscoverySource, type DiscoveryCheckpoint } from "./discovery-source.ts";
import { DiscoveryDatabase, ingestDiscoveryPage } from "./discovery-ingestion.ts";
import { TransactionHistoryDatabase, ingestTransactionPage } from "./transaction-ingestion.ts";
import { CustodyError } from "./handler.ts";

type Data = Record<string, unknown>;
type Source = Pick<HorizonDiscoverySource, "readPage" | "readTransactionPageAtCheckpoint" | "readAccountAtCheckpoint">;
export interface AutomaticIssuanceRetirementControllerDependencies {
  readonly client: ConstructorParameters<typeof CustodyDatabase>[0];
  readonly now: () => number;
  readonly source?: Source;
  readonly fetcher?: typeof fetch;
}
type Pending = "attempt_pending" | "outcome_unknown" | "outcome_failed" | "discovery_pending" | "history_pending";
export type AutomaticIssuanceRetirementProgress =
  | Readonly<{ phase: Pending; request_id: string }>
  | Readonly<{ phase: "retired"; request_id: string; receipt: ReturnType<typeof receipt> }>;

const unavailable = () => new CustodyError("automatic_issuance_retirement_unavailable", 503);
const deniedCode = "unauthorized_issuance_service_scope";
const loadRpc = "d1_load_automatic_issuance_retirement", commitRpc = "d1_retire_automatic_issuance_sequence";
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const maxEpoch = 253402300799, maxLedger = 4294967295;
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function field(value: unknown, key: string): unknown {
  check(value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
  const d = Object.getOwnPropertyDescriptor(value, key);
  check(d?.enumerable && "value" in d);
  return d.value;
}
function exact(value: unknown, keys: string): Data {
  const list = keys.split(",");
  check(value !== null && typeof value === "object" && Reflect.ownKeys(value).length === list.length);
  return Object.fromEntries(list.map(key => [key, field(value, key)]));
}
function text(value: unknown, pattern: RegExp): string {
  check(typeof value === "string" && pattern.test(value)); return value;
}
function integer(value: unknown, min: number, max: number): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max); return value;
}
function sequence(value: unknown): string {
  const s = text(value, /^[1-9][0-9]{0,18}$/); check(BigInt(s) <= 9223372036854775807n); return s;
}
function anchor(value: unknown) {
  const a = exact(value, "sequence,hash,closedAt");
  return Object.freeze({ sequence: integer(a.sequence, 1, maxLedger), hash: text(a.hash, digest), closedAt: integer(a.closedAt, 0, maxEpoch) });
}
function receipt(value: unknown, { namespace, pool, request_id }: AutomaticIssuanceServiceContext) {
  const r = exact(value, "kind,revision,network,namespace,pool,request_id,attempt_id,transaction_hash,outcome_hash,reserved_transaction_sequence,inclusion,observation");
  check(r.kind === "d1_automatic_issuance_retirement" && r.revision === 1 && r.network === "TESTNET" &&
    r.namespace === namespace && r.pool === pool && r.request_id === request_id);
  const o = exact(r.observation, "namespace,pool,networkPassphrase,anchor,sequence,lastModifiedLedger");
  check(o.namespace === namespace && o.pool === pool && o.networkPassphrase === Networks.TESTNET);
  const head = anchor(o.anchor), inclusion = anchor(r.inclusion), reserved = sequence(r.reserved_transaction_sequence);
  const lastModifiedLedger = integer(o.lastModifiedLedger, inclusion.sequence, head.sequence), observed = sequence(o.sequence);
  check(head.sequence > inclusion.sequence && head.closedAt >= inclusion.closedAt && BigInt(observed) >= BigInt(reserved));
  return Object.freeze({ kind: r.kind, revision: r.revision, network: r.network, namespace, pool, request_id,
    attempt_id: text(r.attempt_id, uuid), transaction_hash: text(r.transaction_hash, digest), outcome_hash: text(r.outcome_hash, digest),
    reserved_transaction_sequence: reserved, inclusion,
    observation: Object.freeze({ namespace, pool, networkPassphrase: Networks.TESTNET, anchor: head, sequence: observed, lastModifiedLedger }) });
}
function aligned(a: DiscoveryCheckpoint, b: DiscoveryCheckpoint): boolean {
  return a.through_ledger === b.through_ledger && a.ledger_hash === b.ledger_hash && a.closed_at === b.closed_at;
}
function sameHead(a: ReturnType<typeof anchor>, b: ReturnType<typeof anchor>): boolean {
  return a.sequence === b.sequence && a.hash === b.hash && a.closedAt === b.closedAt;
}

/** Trusted, request-bound composition. This is not a host mount or service authentication. */
export function createAutomaticIssuanceRetirement(
  { actor, namespace, pool, request_id }: AutomaticIssuanceServiceContext, deps: AutomaticIssuanceRetirementControllerDependencies,
): (...args: []) => Promise<AutomaticIssuanceRetirementProgress> {
  check(actor !== pool && StrKey.isValidEd25519PublicKey(actor) && StrKey.isValidEd25519PublicKey(pool));
  text(namespace, uuid); text(request_id, uuid);
  const scope = Object.freeze({ actor, namespace, pool, request_id });
  const args = Object.freeze({ p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id });
  const rpc = deps.client.rpc.bind(deps.client), now = deps.now.bind(deps);
  const provider = deps.source ?? new HorizonDiscoverySource(deps.fetcher);
  const source = Object.freeze({ readPage: provider.readPage.bind(provider),
    readTransactionPageAtCheckpoint: provider.readTransactionPageAtCheckpoint.bind(provider),
    readAccountAtCheckpoint: provider.readAccountAtCheckpoint.bind(provider) });
  const facade = createAutomaticIssuanceRpc(scope, { rpc });
  const progress = (phase: Pending) => Object.freeze({ phase, request_id });
  const retired = (saved: ReturnType<typeof receipt>) => Object.freeze({ phase: "retired" as const, request_id, receipt: saved });

  return async (...input) => {
    if (input.length) throw new CustodyError("invalid_request", 400);
    let denied = false, conflict = false, firstLedger: number | undefined, pending: Pending | undefined;
    function data(reply: unknown, committing = false): unknown {
      const value = field(reply, "data"), error = field(reply, "error");
      if (error === null) return value;
      check(value === null);
      const code = field(error, "code"), message = field(error, "message");
      denied = code === "42501" && message === deniedCode;
      conflict = committing && code === "23505" && (message === "issuance_retirement_evidence_conflict" || message === "issuance_retirement_conflict");
      throw unavailable();
    }
    const client = { async rpc(name: string, parameters: Data) {
      const value = data(await facade.rpc(name, parameters));
      if (name === "d1_load_discovery_state" || name === "d1_load_transaction_history_state") {
        check(field(value, "pool") === pool && field(value, "first_ledger") === firstLedger);
      }
      return { data: value, error: null };
    } };
    async function lookup(kind: string, member: string) {
      const reply = await client.rpc(`d1_load_${kind}`, { p_request_id: request_id, p_authorized_by: actor });
      const r = exact(reply.data, `kind,revision,network,namespace,pool,request_id,${member}`);
      check(r.kind === `d1_${kind}_lookup` && r.revision === 1 && r.network === "TESTNET" &&
        r.namespace === namespace && r.pool === pool && r.request_id === request_id);
      return r[member]; // T13 detaches and validates journal bodies before any evidence refresh.
    }
    function wait(phase: Pending): never { pending = phase; throw unavailable(); }
    function fresh(at: number, closedAt: number) {
      check(Number.isFinite(at) && at >= 0 && at <= maxEpoch);
      return at < closedAt + 30 && closedAt <= at + 2;
    }

    try {
      const saved = data(await rpc(loadRpc, args));
      if (saved !== null) return retired(receipt(saved, scope));

      const signed = await lookup("signed_transaction", "transaction"), attempt = await lookup("submission_attempt", "attempt");
      const outcome = await lookup("issuance_outcome", "outcome");
      let expected: { inclusion: ReturnType<typeof anchor>; attempt: unknown; hash: unknown; outcome: unknown; sequence: unknown } | undefined;
      let closedAt = 0;
      const prove = createAutomaticIssuanceRetirementProof(scope, {
        source, loadJournals: () => Promise.resolve({ signed, attempt, outcome }),
        now() {
          const at = now(); if (!fresh(at, closedAt)) wait("discovery_pending"); return at;
        },
        async loadDiscoveryState() {
          // Only reached after T13's default SDK re-verifies positive stored inclusion.
          const included = field(field(outcome, "observed_outcome"), "observation");
          const inclusion = anchor({ sequence: field(included, "ledger"), hash: field(included, "ledgerHash"), closedAt: field(included, "closedAt") });
          firstLedger = integer(field(field(included, "context"), "firstLedger"), 1, inclusion.sequence);
          expected = { inclusion, attempt: field(outcome, "attempt_id"), hash: field(outcome, "transaction_hash"),
            outcome: field(outcome, "outcome_hash"), sequence: field(field(signed, "reservation"), "transaction_sequence") };
          const discovery = new DiscoveryDatabase(client, namespace, actor);
          const income = await ingestDiscoveryPage(discovery, source);
          if (!income.completeAtAnchor || income.anchor.through_ledger <= inclusion.sequence || income.anchor.closed_at < inclusion.closedAt ||
            !fresh(now(), income.anchor.closed_at)) wait("discovery_pending");
          const history = await ingestTransactionPage(new TransactionHistoryDatabase(client, namespace, actor, pool, "TESTNET"), source);
          if (!history.completeAtAnchor || !aligned(history.anchor, income.anchor)) wait("history_pending");
          const state = await discovery.loadState();
          if (!state.coverage_complete || !state.checkpoint || !aligned(state.checkpoint, income.anchor) ||
            state.checkpoint.cursor !== income.anchor.cursor) wait("discovery_pending");
          closedAt = income.anchor.closed_at;
          return state;
        },
      });
      const proof = await prove().catch(error => {
        if (pending) return progress(pending);
        if (error instanceof CustodyError) {
          if (error.code === "automatic_issuance_retirement_pending") return progress("attempt_pending");
          if (error.code === "automatic_issuance_retirement_unknown") return progress("outcome_unknown");
          if (error.code === "automatic_issuance_retirement_failed") return progress("outcome_failed");
        }
        throw error;
      });
      if ("phase" in proof) return proof;
      const savedRetirement = receipt(data(await rpc(commitRpc, { ...args, p_observation: proof }), true), scope);
      const r = savedRetirement, o = r.observation;
      check(expected && r.attempt_id === expected.attempt && r.outcome_hash === expected.outcome && r.transaction_hash === expected.hash &&
        r.reserved_transaction_sequence === expected.sequence && sameHead(r.inclusion, expected.inclusion) &&
        sameHead(o.anchor, proof.anchor) && o.sequence === proof.sequence && o.lastModifiedLedger === proof.lastModifiedLedger);
      return retired(r);
    } catch {
      // A timed out/malformed write is ambiguous. Only a later invocation loads again.
      if (denied) throw new CustodyError(deniedCode, 403);
      if (conflict) throw new CustodyError("automatic_issuance_retirement_conflict", 409);
      throw unavailable();
    }
  };
}
