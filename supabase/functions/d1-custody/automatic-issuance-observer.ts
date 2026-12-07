import { StrKey } from "@stellar/stellar-sdk";
import type { DiscoveryCheckpoint, HorizonDiscoverySource } from "./discovery-source.ts";
import { CustodyError } from "./handler.ts";

type Data = Record<string, unknown>;
type Scope = Readonly<{ actor: string; namespace: string; pool: string }>;
export interface AutomaticIssuanceObserverDependencies {
  readonly client: { rpc(name: string, args: Data): PromiseLike<{ data: unknown; error: unknown }> };
  readonly source: Pick<HorizonDiscoverySource, "readPage">;
}
export type AutomaticIssuanceObserverState = Readonly<Scope & {
  kind: "d1_issuance_observer_state"; revision: 1; first_ledger: number; version: string;
  checkpoint: Readonly<DiscoveryCheckpoint> | null; cursor: string; coverage_complete: boolean;
}>;
const kind = "d1_issuance_observer_state";
const maxLedger = 4294967295, maxTime = 253402300799, maxVersion = 9223372036854775807n;
const hash = /^[0-9a-f]{64}$/, uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const unavailable = () => new CustodyError("automatic_issuance_observer_unavailable", 503);
function check(ok: unknown): asserts ok { if (!ok) throw unavailable(); }
function plain(value: unknown): asserts value is object {
  check(value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}
function field(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  check(d?.enumerable && "value" in d); return d.value;
}
function exact(value: unknown, keys: string): Data {
  plain(value);
  const names = keys.split(",");
  check(Reflect.ownKeys(value).length === names.length);
  return Object.fromEntries(names.map(key => [key, field(value, key)]));
}
function text(value: unknown, pattern: RegExp): string {
  check(typeof value === "string" && pattern.test(value)); return value;
}
function address(value: unknown): asserts value is string {
  check(typeof value === "string" && StrKey.isValidEd25519PublicKey(value));
}
function integer(value: unknown, min: number, max: number): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max);
  return value;
}
function decimal(value: unknown, max = 18446744073709551615n): string {
  const s = text(value, /^(0|[1-9][0-9]{0,19})$/); check(BigInt(s) <= max); return s;
}
function operationToken(n: bigint): boolean {
  return (n >> 32n) > 0n && (n & 4095n) > 0n && ((n >> 12n) & 1048575n) > 0n;
}
function anchor(a: Data, floor: number) {
  return { through_ledger: integer(a.through_ledger, floor, maxLedger), ledger_hash: text(a.ledger_hash, hash),
    closed_at: integer(a.closed_at, 0, maxTime) };
}
function state(value: unknown, scope: Scope): AutomaticIssuanceObserverState {
  const s = exact(value, "kind,revision,actor,namespace,pool,first_ledger,version,checkpoint,cursor,coverage_complete");
  check(s.kind === kind && s.revision === 1 && s.actor === scope.actor && s.namespace === scope.namespace && s.pool === scope.pool);
  const first_ledger = integer(s.first_ledger, 1, maxLedger), coverage_complete = s.coverage_complete;
  const version = decimal(s.version, maxVersion), cursor = decimal(s.cursor), id = BigInt(cursor);
  check(typeof coverage_complete === "boolean");
  let checkpoint = null;
  if (s.checkpoint === null) check(version === "0" && cursor === "0" && !coverage_complete);
  else {
    const c = exact(s.checkpoint, "cursor,through_ledger,ledger_hash,closed_at");
    const head = anchor(c, first_ledger);
    check(version !== "0" && c.cursor === cursor && (id === 0n ? coverage_complete : operationToken(id)) &&
      (id >> 32n) <= BigInt(head.through_ledger));
    checkpoint = Object.freeze({ cursor, ...head });
  }
  return Object.freeze({ kind, revision: 1, ...scope, first_ledger, version, checkpoint, cursor, coverage_complete });
}
function sameAnchor(a: Readonly<DiscoveryCheckpoint>, b: Omit<DiscoveryCheckpoint, "cursor">): boolean {
  return a.through_ledger === b.through_ledger && a.ledger_hash === b.ledger_hash && a.closed_at === b.closed_at;
}

// HorizonDiscoverySource uses parseDiscoveredOperation to establish provenance.
// At this seam validate the DTO and projected evidence, not the raw envelope again.
const commonOperation = "kind,sdk_type,source,confirmed_at,memo,raw";
function operation(value: unknown, pool: string) {
  plain(value);
  const type = field(value, "kind");
  check(type === "incoming_payment" || type === "outgoing_payment" || type === "account_created" || type === "quarantined");
  const op = exact(value, commonOperation + (type === "incoming_payment" ? ",donor,pool,asset,amount" :
    type === "outgoing_payment" ? ",destination,asset,amount" : type === "account_created" ? ",funder,pool,starting_balance" : ",reason"));
  address(op.source); integer(op.sdk_type, 0, 2147483647);
  const raw = exact(op.raw, "operation,transaction"); plain(raw.operation); plain(raw.transaction);
  if (type === "incoming_payment" || type === "outgoing_payment") {
    if (type === "incoming_payment") check(op.pool === pool && op.donor === op.source && op.source !== pool);
    else { check(op.source === pool); address(op.destination); }
    plain(op.asset);
    const a = field(op.asset, "type");
    if (a === "native") exact(op.asset, "type");
    else { check(a === "issued"); const asset = exact(op.asset, "type,code,issuer"); text(asset.code, /^[A-Za-z0-9]{1,12}$/); address(asset.issuer); }
    check(op.sdk_type === 1); amount(op.amount);
  } else if (type === "account_created") {
    check(op.sdk_type === 0 && op.pool === pool && op.funder === op.source); amount(op.starting_balance);
  } else check(op.reason === "unsupported_operation" || op.reason === "unrelated_payment" || op.reason === "unrelated_creation");
  const memo = exact(op.memo, "type,value");
  let memo_hash = null;
  if (memo.type === "hash" || memo.type === "return") {
    const digest = text(memo.value, hash);
    if (type === "incoming_payment" && memo.type === "hash") memo_hash = digest;
  } else if (memo.type === "id") decimal(memo.value);
  else if (memo.type === "text") check(typeof memo.value === "string");
  else check(memo.type === "none" && memo.value === null);
  return { type, confirmed_at: integer(op.confirmed_at, 0, maxTime), memo_hash };
}
function amount(value: unknown) {
  const n = BigInt(text(value, /^(0|[1-9][0-9]{0,11})\.[0-9]{7}$/).replace(".", ""));
  check(n > 0n && n <= maxVersion);
}
function project(value: unknown, s: AutomaticIssuanceObserverState) {
  const { page, complete } = exact(value, "page,complete");
  const p = exact(page, "revision,from_cursor,to_cursor,through_ledger,ledger_hash,closed_at,records");
  check(p.revision === 1 && p.from_cursor === s.cursor);
  const head = anchor(p, s.first_ledger), old = s.checkpoint, to_cursor = decimal(p.to_cursor);
  if (old) check(sameAnchor(old, head) || (head.through_ledger > old.through_ledger &&
    head.closed_at > old.closed_at && head.ledger_hash !== old.ledger_hash));
  const list = p.records;
  check(Array.isArray(list) && Object.getPrototypeOf(list) === Array.prototype);
  const count = integer(Object.getOwnPropertyDescriptor(list, "length")?.value, 0, 50);
  check(Reflect.ownKeys(list).length === count + 1 && complete === (count === 0));
  let last = BigInt(s.cursor), previousTime: number | undefined;
  const records = [];
  for (let i = 0; i < count; i++) {
    const r = exact(field(list, String(i)), "paging_token,operation_id,ledger,transaction_hash,operation");
    const paging_token = decimal(r.paging_token), next = BigInt(paging_token);
    const ledger = integer(r.ledger, 1, head.through_ledger), transaction_hash = text(r.transaction_hash, hash);
    check(r.operation_id === paging_token && next > last && operationToken(next) && (next >> 32n) === BigInt(ledger));
    const op = operation(r.operation, s.pool), at = op.confirmed_at;
    check(at <= head.closed_at && (ledger !== head.through_ledger || at === head.closed_at));
    if (previousTime !== undefined) check(at >= previousTime && ((last >> 32n) !== BigInt(ledger) || at === previousTime));
    if (old) check((!s.coverage_complete || ledger > old.through_ledger) &&
      (ledger < old.through_ledger ? at <= old.closed_at : ledger === old.through_ledger ? at === old.closed_at : at >= old.closed_at));
    records.push(Object.freeze({ type: op.type, paging_token, operation_id: paging_token, ledger, transaction_hash,
      confirmed_at: at, memo_hash: op.memo_hash }));
    last = next; previousTime = at;
  }
  check(to_cursor === String(last));
  return Object.freeze({ revision: 1, from_cursor: s.cursor, to_cursor, ...head, complete, records: Object.freeze(records) });
}
function data(reply: unknown): unknown {
  plain(reply);
  check(field(reply, "error") === null);
  return field(reply, "data");
}

/** Binds trusted service ports; 062/068 still enforce live authorization and durable CAS. */
export function createAutomaticIssuanceObserver(input: Scope, deps: AutomaticIssuanceObserverDependencies):
  () => Promise<AutomaticIssuanceObserverState> {
  try {
    const { actor, namespace, pool } = exact(input, "actor,namespace,pool");
    address(actor); address(pool); check(actor !== pool);
    const scope = Object.freeze({ actor, namespace: text(namespace, uuid), pool });
    const args = Object.freeze({ p_actor: actor, p_namespace: scope.namespace, p_pool: pool });
    const { client, source } = deps, rpc = client.rpc.bind(client), read = source.readPage.bind(source);
    return async (...input: []) => {
      if (input.length) throw new CustodyError("invalid_request", 400);
      try {
        const s = state(data(await rpc("d1_load_issuance_observer", args)), scope);
        const next = BigInt(s.version) + 1n;
        check(next <= maxVersion);
        const p_page = project(await read(Object.freeze({ pool, firstLedger: s.first_ledger, checkpoint: s.checkpoint })), s);
        const reply = await rpc("d1_commit_issuance_observer_page", Object.freeze({ ...args, p_version: s.version, p_page }));
        const r = state(data(reply), scope);
        check(r.version === String(next) && r.first_ledger === s.first_ledger && r.checkpoint &&
          r.cursor === p_page.to_cursor && sameAnchor(r.checkpoint, p_page) && r.coverage_complete === p_page.complete);
        return r;
      } catch { throw unavailable(); } // No retry or readback after an ambiguous acknowledgement.
    };
  } catch { throw unavailable(); }
}
