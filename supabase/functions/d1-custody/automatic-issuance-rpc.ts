import type { CustodyDatabase } from "./adapters.ts";
import type { AutomaticPreparationServiceContext } from "./automatic-preparation.ts";

type RpcClient = ConstructorParameters<typeof CustodyDatabase>[0];
type Data = Record<string, unknown>;
type Fields = Readonly<Record<string, "string" | "integer" | "jsonb">>;
type Identity = "p_request_id" | "p_namespace";
interface Operation {
  identity: Identity;
  required: Fields;
  optional?: Fields;
}

export interface AutomaticIssuanceServiceContext extends AutomaticPreparationServiceContext {
  readonly request_id: string;
}

const request = (required: Fields = {}): Operation => ({ identity: "p_request_id", required });
const namespace = (required: Fields = {}, optional?: Fields): Operation =>
  ({ identity: "p_namespace", required, optional });
const list: Fields = { p_after: "string", p_limit: "integer" };

// Original signatures pinned by migration 064, excluding its shared validator.
const operations: Readonly<Record<string, Operation>> = {
  d1_register_issuance_intent: request(),
  d1_reserve_issuance_sequence: request({ p_observed_account_sequence: "string" }),
  d1_load_unsigned_transaction: request(),
  d1_save_unsigned_transaction: request({ p_unsigned_xdr: "string", p_transaction_hash: "string" }),
  d1_load_issuance_fee_commitments: request(),
  d1_record_issuance_fee_commitment: request({
    p_issuance_fee_stroops: "string", p_future_refund_fee_stroops: "string",
  }),
  d1_load_initial_financial_observation: request({ p_snapshot_hash: "string" }),
  d1_record_initial_financial_observation: request({ p_snapshot: "jsonb" }),
  d1_record_fresh_initial_financial_observation: request({ p_snapshot: "jsonb" }),
  d1_load_signed_transaction: request(),
  d1_record_signed_transaction: request({ p_snapshot_hash: "string", p_signed_xdr: "string" }),
  d1_load_submission_attempt: request(),
  d1_claim_submission_attempt: request({ p_snapshot_hash: "string", p_attempt_id: "string" }),
  d1_load_issuance_outcome: request(),
  d1_record_issuance_outcome: request({ p_observed_outcome: "jsonb" }),

  d1_load_active_issuance_sequence: namespace(),
  d1_load_discovery_checkpoint: namespace(),
  d1_record_discovery_page: namespace({ p_page: "jsonb" }),
  d1_load_discovery_state: namespace(),
  d1_load_operating_credit: namespace({ p_operation_id: "string" }),
  d1_record_operating_credit: namespace({ p_observation: "jsonb" }),
  d1_load_transaction_history_state: namespace(),
  d1_record_transaction_page: namespace({ p_page: "jsonb" }),
  d1_list_transaction_records: namespace({}, list),
  d1_load_operating_credit_state: namespace(),
  d1_list_operating_credits: namespace({}, list),
};

const invalidArgs = "invalid_automatic_issuance_arguments";
const invalid = () => new TypeError(invalidArgs);
const failure = (code: string, message: string) => ({ data: null, error: { code, message } });

function ownData(value: object, key: PropertyKey): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (typeof key !== "string" || !field?.enumerable || !("value" in field)) throw invalid();
  return field.value;
}

function record(value: unknown): Data {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  return Object.fromEntries(Reflect.ownKeys(value).map((key) => [key, ownData(value, key)]));
}

// Snapshot JSON values without coercion or invoking getters/serialization hooks.
// SQL validates each journal's canonical domain shape, not this facade.
function json(value: unknown, active = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))) return value;
  if (typeof value !== "object" || active.has(value)) throw invalid();
  active.add(value);
  let result;
  if (Array.isArray(value)) {
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (Object.getPrototypeOf(value) !== Array.prototype || !Number.isInteger(length) ||
      length + 1 !== Reflect.ownKeys(value).length) throw invalid();
    result = Array.from({ length }, (_, i) => json(ownData(value, String(i)), active));
  } else {
    result = Object.fromEntries(Object.entries(record(value)).map(([key, v]) => [key, json(v, active)]));
  }
  active.delete(value);
  return result;
}

function translate(input: unknown, { identity, required, optional }: Operation) {
  const args = record(input);
  const actor = ownData(args, "p_authorized_by");
  const scope = ownData(args, identity);
  if (typeof actor !== "string" || typeof scope !== "string" ||
    !Object.keys(required).every((key) => Object.hasOwn(args, key))) throw invalid();

  const payload: Data = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === "p_authorized_by" || key === identity) continue;
    const type = Object.hasOwn(required, key) ? required[key]
      : optional && Object.hasOwn(optional, key) ? optional[key] : undefined;
    if (type === "jsonb") payload[key] = json(value);
    else if ((type === "string" && typeof value === "string") ||
      (type === "integer" && Number.isInteger(value))) payload[key] = value;
    else throw invalid();
  }
  return { actor, scope, payload };
}

/** Bind trusted server context after service authentication and validated automatic preparation. */
export function createAutomaticIssuanceRpc(
  { actor, namespace, pool, request_id }: AutomaticIssuanceServiceContext,
  client: RpcClient,
): RpcClient {
  const invoke = client.rpc.bind(client);
  return Object.freeze({
    async rpc(name: string, args: Data) {
      // Migration 070 is standalone; it is not an operation of dispatcher 065.
      if (name === "d1_load_automatic_successor_evidence") {
        const bound = {
          p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id,
        };
        let supplied: Data;
        try {
          supplied = record(args);
          if (Object.keys(supplied).length !== Object.keys(bound).length ||
            !Object.keys(bound).every(key => typeof ownData(supplied, key) === "string")) {
            throw invalid();
          }
        } catch {
          return failure("22023", invalidArgs);
        }
        if (!Object.entries(bound).every(([key, value]) => supplied[key] === value)) {
          return failure("42501", "unauthorized_issuance_service_scope");
        }
        return invoke(name, bound);
      }
      if (typeof name !== "string" || !Object.hasOwn(operations, name)) {
        return failure("22023", "invalid_automatic_issuance_operation");
      }
      const operation = operations[name];
      let translated;
      try {
        translated = translate(args, operation);
      } catch {
        return failure("22023", invalidArgs);
      }
      const expected = operation.identity === "p_request_id" ? request_id : namespace;
      if (translated.actor !== actor || translated.scope !== expected) {
        return failure("42501", "unauthorized_issuance_service_scope");
      }
      return invoke("d1_automatic_issuance", {
        p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id,
        p_operation: name, p_payload: translated.payload,
      });
    },
  });
}
