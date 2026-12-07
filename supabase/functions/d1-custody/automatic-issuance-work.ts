import { StrKey } from "@stellar/stellar-sdk";
import type { CustodyDatabase } from "./adapters.ts";
import type { AutomaticIssuanceWork, AutomaticIssuanceWorkPort, AutomaticIssuanceWorkReport } from "./automatic-issuance-work-port.ts";
import type { AutomaticPreparationServiceContext } from "./automatic-preparation.ts";
import { CustodyError } from "./handler.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
const unavailable = () => new CustodyError("automatic_issuance_work_unavailable", 503);
const invalid = () => new CustodyError("invalid_request", 400);
const denied = "unauthorized_issuance_service_scope";
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;
const positiveDecimal = /^[1-9][0-9]{0,19}$/;
const retryable = ["ready", "unresolved", "ambiguous"] as const;
const dispositions = [...retryable, "manual_review", "expired_unprepared", "complete"] as const;
// The order is 069's v_phases, not evidence that an attempt currently exists.
const phases = ["discovery_pending", "history_pending", "submission_unknown", "attempt_pending",
  "submission_acknowledged", "issuance_failed", "included_unobserved", "cb_observed"] as const;
const eventKeys = ["operation_id", "transaction_hash", "memo_hash", "confirmed_at", "ledger"] as const;
const workKeys = [...eventKeys, "incident_id", "version", "due_at", "disposition", "last_phase",
  "request_id", "attempt_id", "outcome", "retired", "cb_seen"];

function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function plain(value: unknown): asserts value is object {
  check(value !== null && typeof value === "object");
  const prototype = Object.getPrototypeOf(value);
  check(prototype === Object.prototype || prototype === null);
}
function field(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  check(descriptor?.enumerable && "value" in descriptor);
  return descriptor.value;
}
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  plain(value); check(Reflect.ownKeys(value).length === keys.length);
  return Object.fromEntries(keys.map(key => [key, field(value, key)]));
}
function text(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function oneOf<const T extends string>(value: unknown, options: readonly T[]): value is T {
  return options.some(option => option === value);
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match.slice(1).map(n => Number(n ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && day >= 1 && day <= days[month - 1] && hour <= 23 && minute <= 59 && second <= 59 &&
    offsetHour <= 23 && offsetMinute <= 59;
}
function work(value: unknown): AutomaticIssuanceWork {
  const { operation_id, transaction_hash, memo_hash, confirmed_at, ledger, incident_id, version, due_at, disposition,
    last_phase, request_id, attempt_id, outcome, retired, cb_seen } = exact(value, workKeys);
  check(text(operation_id, positiveDecimal) && BigInt(operation_id) <= 18446744073709551615n &&
    integer(ledger, 1, 4294967295) && BigInt(ledger) === (BigInt(operation_id) >> 32n) &&
    integer(confirmed_at, 0, 253402300799) && text(transaction_hash, hash) && text(memo_hash, hash));
  check((incident_id === null || typeof incident_id === "string") &&
    text(version, positiveDecimal) && BigInt(version) <= 9223372036854775807n && oneOf(disposition, dispositions));
  check((due_at === null || timestamp(due_at)) && (due_at !== null) === oneOf(disposition, retryable));
  check((last_phase === null || oneOf(last_phase, phases)) &&
    (request_id === null || text(request_id, uuid)) && (attempt_id === null || text(attempt_id, uuid)) &&
    (outcome === null || outcome === "success" || outcome === "failed") &&
    typeof retired === "boolean" && typeof cb_seen === "boolean");
  check(cb_seen === (last_phase === "cb_observed") && (attempt_id === null || request_id !== null) &&
    (outcome === null || attempt_id !== null) && (!retired || outcome === "success") &&
    (outcome !== "success" || last_phase === "included_unobserved" || cb_seen) &&
    (outcome !== "failed" || disposition === "manual_review") &&
    (disposition === "complete") === (cb_seen && retired));
  return Object.freeze({ operation_id, transaction_hash, memo_hash, confirmed_at, ledger, incident_id, version, due_at,
    disposition, last_phase, request_id, attempt_id, outcome, retired, cb_seen });
}
function root(value: unknown) {
  const receipt = exact(value, ["kind", "revision", "status", "work"]);
  check(receipt.kind === "d1_issuance_observer_work" && receipt.revision === 1);
  return receipt;
}
function report(value: unknown): AutomaticIssuanceWorkReport {
  try {
    const { phase, request_id } = exact(value, ["phase", "request_id"]);
    if ((phase === "retry" || phase === "pre_admission_expired") && request_id === null) return { phase, request_id };
    if (oneOf(phase, phases) && text(request_id, uuid)) return { phase, request_id };
  } catch { /* Invalid descriptor or shape. */ }
  throw invalid();
}
function checkProgress(old: AutomaticIssuanceWork, next: AutomaticIssuanceWork, sent: AutomaticIssuanceWorkReport) {
  check(eventKeys.every(key => old[key] === next[key]) && BigInt(next.version) === BigInt(old.version) + 1n);
  check((old.incident_id === null || old.incident_id === next.incident_id) &&
    (old.request_id === null || old.request_id === next.request_id) &&
    (sent.request_id === null || sent.request_id === next.request_id));
  const rank = (phase: AutomaticIssuanceWork["last_phase"]) => phase === null ? -1 : phases.indexOf(phase);
  check(rank(next.last_phase) >= rank(old.last_phase));
  // 069 accepts this report only with canonical successful inclusion evidence.
  if (sent.phase === "included_unobserved") check(next.outcome === "success");
  if (next.cb_seen !== old.cb_seen || sent.phase === "cb_observed") {
    check(sent.phase === "cb_observed" && next.cb_seen && next.outcome === "success");
  }
  // 069 can suppress previously valid current evidence on conflict, never silently rebind it.
  const conflict = next.disposition === "manual_review";
  check((old.attempt_id === null || old.attempt_id === next.attempt_id || (conflict && next.attempt_id === null)) &&
    (old.outcome === null || old.outcome === next.outcome || (conflict && next.outcome === null)) &&
    (!old.retired || next.retired || conflict));
}

/** Bind authenticated host scope without granting service membership or mounting a tick. */
export function createAutomaticIssuanceWork(scope: AutomaticPreparationServiceContext, client: Client): AutomaticIssuanceWorkPort {
  let binding, rpc: Client["rpc"];
  try {
    const { actor, namespace, pool } = exact(scope, ["actor", "namespace", "pool"]);
    check(typeof actor === "string" && typeof pool === "string" && actor !== pool && text(namespace, uuid) &&
      StrKey.isValidEd25519PublicKey(actor) && StrKey.isValidEd25519PublicKey(pool));
    binding = { p_actor: actor, p_namespace: namespace, p_pool: pool };
    rpc = client.rpc.bind(client);
  } catch { throw unavailable(); }
  const receipts = new WeakSet<AutomaticIssuanceWork>();
  async function invoke(name: string, args: Record<string, unknown>) {
    let denial = false;
    try {
      const reply = await rpc(name, args);
      plain(reply);
      const data = field(reply, "data"), error = field(reply, "error");
      if (error === null) return root(data);
      check(data === null); plain(error);
      denial = field(error, "code") === "42501" && field(error, "message") === denied;
    } catch { throw unavailable(); }
    throw denial ? new CustodyError(denied, 403) : unavailable();
  }
  // Descriptor inspection may itself throw on a hostile proxy; never leak that error.
  function decode(value: unknown) {
    try { return work(value); } catch { throw unavailable(); }
  }
  return Object.freeze<AutomaticIssuanceWorkPort>({
    async select(...args: []) {
      if (args.length !== 0) throw invalid();
      const result = await invoke("d1_select_issuance_observer_work", { ...binding });
      const status = result.status;
      if ((status === "idle" || status === "held") && result.work === null) return Object.freeze({ status, work: null });
      check(status === "selected");
      const selected = decode(result.work); receipts.add(selected);
      return Object.freeze({ status, work: selected });
    },
    async record(...args: [AutomaticIssuanceWork, AutomaticIssuanceWorkReport]) {
      const [old, value] = args;
      if (args.length !== 2 || !receipts.has(old)) throw invalid();
      const p_report = report(value);
      // A descriptor trap can reenter record while the report is being validated.
      if (!receipts.delete(old)) throw invalid();
      const result = await invoke("d1_record_issuance_observer_progress", {
        ...binding, p_operation_id: old.operation_id, p_version: old.version, p_report: Object.freeze(p_report),
      });
      check(result.status === "recorded");
      const next = decode(result.work); checkProgress(old, next, p_report);
      receipts.add(next);
      return next;
    },
  });
}
