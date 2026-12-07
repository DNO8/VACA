import { deepStrictEqual as equal, rejects, strictEqual as same } from "node:assert/strict";
import { CustodyDatabase } from "../../functions/d1-custody/adapters.ts";
import { createAutomaticIssuanceRpc } from "../../functions/d1-custody/automatic-issuance-rpc.ts";

const service = {
  actor: "fixture-issuance-service",
  namespace: "00000000-0000-4000-8000-000000000001",
  pool: "fixture-pool",
  request_id: "00000000-0000-4000-8000-000000000002",
};
const foreign = "00000000-0000-4000-8000-000000000003";
const request = { p_authorized_by: service.actor, p_request_id: service.request_id };
const namespace = { p_authorized_by: service.actor, p_namespace: service.namespace };
const snapshotHash = "a".repeat(64);
const transactionHash = "b".repeat(64);
const unsigned = { p_unsigned_xdr: "fixture-unsigned-xdr", p_transaction_hash: transactionHash };
const snapshot = { p_snapshot: { revision: 1, flags: [false, null, 2.5, "snapshot"] } };
const page = { p_page: { records: [{ id: "42" }] } };
const success = { data: { kind: "fixture-canonical", revision: 1, records: [] }, error: null };
const badArgs = { data: null, error: { code: "22023", message: "invalid_automatic_issuance_arguments" } };
const badOperation = { data: null, error: { code: "22023", message: "invalid_automatic_issuance_operation" } };
const denied = { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };

type Args = Record<string, unknown>;
type Rpc = ConstructorParameters<typeof CustodyDatabase>[0]["rpc"];
const requestCases: [string, Args][] = [
  ["d1_register_issuance_intent", {}],
  ["d1_reserve_issuance_sequence", { p_observed_account_sequence: "123" }],
  ["d1_load_unsigned_transaction", {}],
  ["d1_save_unsigned_transaction", unsigned],
  ["d1_load_issuance_fee_commitments", {}],
  ["d1_record_issuance_fee_commitment", { p_issuance_fee_stroops: "100", p_future_refund_fee_stroops: "200" }],
  ["d1_load_initial_financial_observation", { p_snapshot_hash: snapshotHash }],
  ["d1_record_initial_financial_observation", snapshot],
  ["d1_record_fresh_initial_financial_observation", snapshot],
  ["d1_load_signed_transaction", {}],
  ["d1_record_signed_transaction", { p_snapshot_hash: snapshotHash, p_signed_xdr: "fixture-signed-xdr" }],
  ["d1_load_submission_attempt", {}],
  ["d1_claim_submission_attempt", { p_snapshot_hash: snapshotHash, p_attempt_id: foreign }],
  ["d1_load_issuance_outcome", {}],
  ["d1_record_issuance_outcome", { p_observed_outcome: { kind: "fixture-outcome" } }],
];
const namespaceCases: [string, Args][] = [
  ["d1_load_active_issuance_sequence", {}],
  ["d1_load_discovery_checkpoint", {}],
  ["d1_record_discovery_page", page],
  ["d1_load_discovery_state", {}],
  ["d1_load_operating_credit", { p_operation_id: "42" }],
  ["d1_record_operating_credit", { p_observation: { id: "42" } }],
  ["d1_load_transaction_history_state", {}],
  ["d1_record_transaction_page", page],
  ["d1_list_transaction_records", {}],
  ["d1_load_operating_credit_state", {}],
  ["d1_list_operating_credits", {}],
];

function expected(p_operation: string, p_payload: Args): [string, Args] {
  return ["d1_automatic_issuance", {
    p_actor: service.actor,
    p_namespace: service.namespace,
    p_pool: service.pool,
    p_request_id: service.request_id,
    p_operation,
    p_payload,
  }];
}

function fixture(context = service, respond: Rpc = () => Promise.resolve(success)) {
  const backend = {
    calls: [] as [string, Args][],
    rpc(name: string, args: Args) {
      this.calls.push([name, args]);
      return respond(name, args);
    },
  };
  return { facade: createAutomaticIssuanceRpc(context, backend), backend, calls: backend.calls };
}

for (const [identity, cases] of [[request, requestCases], [namespace, namespaceCases]] as const) {
  for (const [name, payload] of cases) {
    Deno.test(`${name} translates its exact 064 signature`, async () => {
      const { facade, calls } = fixture();
      same(await facade.rpc(name, { ...identity, ...payload }), success);
      equal(calls, [expected(name, payload)]);
    });
  }
}

Deno.test("list arguments default in SQL only when omitted, independently", async () => {
  for (const name of ["d1_list_transaction_records", "d1_list_operating_credits"]) {
    const { facade, calls } = fixture();
    const variants = [{}, { p_after: "0" }, { p_limit: 100 }, { p_after: "42", p_limit: 1 }];
    for (const payload of variants) same(await facade.rpc(name, { ...namespace, ...payload }), success);
    equal(calls, variants.map((payload) => expected(name, payload)));
  }
});

Deno.test("unknown, private core, preparation, and refund operations never reach the backend", async () => {
  const { facade, calls } = fixture();
  for (const name of ["", "d1_automatic_issuance", "public.d1_load_issuance_outcome",
    "d1_load_issuance_outcome_automatic_core", "release_request_valid_key", "d1_prepare",
    "d1_prepare_automatic", "d1_claim_refund_submission_attempt", "d1_load_refund_outcome",
    "d1_load_issuance_outcome; SELECT 1", "constructor", "__proto__"]) {
    equal(await facade.rpc(name, request), badOperation, name);
    equal(calls, [], name);
  }
});

Deno.test("only the bound actor and the signature's own request or namespace can be used", async () => {
  const { facade, calls } = fixture();
  for (const [name, identity, key] of [
    ["d1_load_issuance_outcome", request, "p_request_id"],
    ["d1_load_discovery_state", namespace, "p_namespace"],
  ] as const) {
    for (const field of ["p_authorized_by", key]) {
      equal(await facade.rpc(name, { ...identity, [field]: foreign }), denied);
      const missing: Args = { ...identity };
      delete missing[field];
      equal(await facade.rpc(name, missing), badArgs);
      equal(await facade.rpc(name, { ...identity, [field]: null }), badArgs);
      equal(calls, []);
    }
    const otherKey = key === "p_request_id" ? "p_namespace" : "p_request_id";
    equal(await facade.rpc(name, { p_authorized_by: service.actor, [otherKey]: foreign }), badArgs);
    for (const extra of [otherKey, "p_actor", "p_pool", "actor", "pool", "namespace", "request_id",
      "p_operation", "p_payload", "__proto__"]) {
      equal(await facade.rpc(name, { ...identity, [extra]: foreign }), badArgs, extra);
      equal(calls, []);
    }
  }
});

Deno.test("malformed, extra or non-data argument fields do not reach the backend", async () => {
  const { facade, calls } = fixture();
  for (const [identity, cases] of [[request, requestCases], [namespace, namespaceCases]] as const) {
    for (const [name, payload] of cases) {
      const args = { ...identity, ...payload };
      equal(await facade.rpc(name, { ...args, p_extra: 1 }), badArgs, name);
      for (const key of Object.keys(payload)) {
        const missing: Args = { ...args };
        delete missing[key];
        equal(await facade.rpc(name, missing), badArgs, `${name}: missing ${key}`);
        equal(await facade.rpc(name, { ...args, [key]: undefined }), badArgs, `${name}: ${key}`);
        if (typeof payload[key] === "string") {
          equal(await facade.rpc(name, { ...args, [key]: 123 }), badArgs, `${name}: ${key}`);
        }
      }
      equal(calls, [], name);
    }
  }
  const getter = { ...request, get p_request_id(): string { throw new Error("do not read getter"); } };
  const hidden = Object.defineProperty({ ...request }, "hidden", { value: 1 });
  for (const args of [null, [], "not a record", Object.create(request), getter, hidden,
    { ...request, [Symbol("extra")]: true }]) {
    equal(await facade.rpc("d1_load_issuance_outcome", args as Args), badArgs);
    equal(calls, []);
  }
  for (const name of ["d1_list_transaction_records", "d1_list_operating_credits"]) {
    for (const payload of [{ p_after: null }, { p_after: 0 }, { p_after: undefined },
      ...[null, undefined, "100", 1.5, NaN, Infinity].map((p_limit) => ({ p_limit }))]) {
      equal(await facade.rpc(name, { ...namespace, ...payload }), badArgs);
      equal(calls, []);
    }
  }
});

Deno.test("JSONB values reach canonical validation unchanged, not as identity overrides", async () => {
  const { facade, calls } = fixture();
  const name = "d1_record_initial_financial_observation";
  const cycle: Args = {};
  cycle.self = cycle;
  for (const value of [undefined, 42n, { nested: [NaN] }, { omitted: undefined }, cycle,
    { toJSON() { throw new Error("do not serialize hooks"); } }]) {
    equal(await facade.rpc(name, { ...request, p_snapshot: value }), badArgs);
    equal(calls, []);
  }
  const values = [null, false, "text", 2.5, [null, "item"], { actor: foreign, pool: foreign,
    namespace: foreign, request_id: foreign, p_actor: foreign, p_request_id: foreign }];
  for (const p_snapshot of values) same(await facade.rpc(name, { ...request, p_snapshot }), success);
  equal(calls, values.map((p_snapshot) => expected(name, { p_snapshot })));
});

Deno.test("the captured context cannot be changed or substituted between calls", async () => {
  const context = { ...service };
  const { facade, calls } = fixture(context);
  Object.assign(context, { actor: foreign, namespace: foreign, pool: foreign, request_id: foreign });
  const requestOp = "d1_load_issuance_outcome", namespaceOp = "d1_load_discovery_state";
  equal(await facade.rpc(requestOp, { p_authorized_by: foreign, p_request_id: foreign }), denied);
  equal(await facade.rpc(namespaceOp, { p_authorized_by: foreign, p_namespace: foreign }), denied);
  equal(calls, []);
  same(await facade.rpc(requestOp, request), success);
  same(await facade.rpc(namespaceOp, namespace), success);
  equal(calls, [expected(requestOp, {}), expected(namespaceOp, {})]);
});

Deno.test("canonical backend error identity and transport rejection survive without retries", async () => {
  const name = "d1_claim_submission_attempt";
  const payload = { p_snapshot_hash: snapshotHash, p_attempt_id: foreign };
  const backendError = { ...denied, details: "scope revoked" };
  const failure = new Error("submission acknowledgement uncertain");
  const { facade, calls } = fixture(service, () => calls.length === 1
    ? Promise.resolve(backendError) : Promise.reject(failure));
  same(await facade.rpc(name, { ...request, ...payload }), backendError);
  equal(calls, [expected(name, payload)]);
  await rejects(async () => await facade.rpc(name, { ...request, ...payload }), (error) => error === failure);
  equal(calls, [expected(name, payload), expected(name, payload)]);
});

const evidenceName = "d1_load_automatic_successor_evidence";
const evidenceArgs = {
  p_actor: service.actor, p_namespace: service.namespace,
  p_pool: service.pool, p_request_id: service.request_id,
};

Deno.test("d1_load_automatic_successor_evidence calls only its exact standalone SQL signature", async () => {
  const { facade, calls } = fixture();
  for (const args of [{ ...evidenceArgs }, Object.assign(Object.create(null), evidenceArgs)]) {
    same(await facade.rpc(evidenceName, args), success);
    equal(calls.at(-1), [evidenceName, evidenceArgs]);
    same(calls.at(-1)![1] === args, false);
    equal(args, Object.assign(Object.create(Object.getPrototypeOf(args)), evidenceArgs));
  }
  same(calls.length, 2);
  for (const name of [`public.${evidenceName}`, `${evidenceName}_automatic_core`, `${evidenceName}; SELECT 1`]) {
    equal(await facade.rpc(name, evidenceArgs), badOperation);
    same(calls.length, 2);
  }
});

Deno.test("d1_load_automatic_successor_evidence rejects malformed shape without transport or getter calls", async () => {
  const { facade, calls } = fixture();
  let getterCalls = 0;
  for (const key of Object.keys(evidenceArgs)) {
    const missing: Args = { ...evidenceArgs };
    delete missing[key];
    for (const args of [missing, ...[null, undefined, 1, true, {}, []].map(value => ({ ...evidenceArgs, [key]: value }))]) {
      equal(await facade.rpc(evidenceName, args), badArgs);
      equal(calls, []);
    }
    const accessor = Object.defineProperty({ ...evidenceArgs }, key, {
      enumerable: true, get() { getterCalls++; return "unexpected"; },
    });
    const hidden = Object.defineProperty({ ...evidenceArgs }, key, { enumerable: false });
    for (const args of [accessor, hidden]) {
      equal(await facade.rpc(evidenceName, args), badArgs);
      equal(calls, []);
      same(getterCalls, 0);
    }
  }
  for (const key of ["p_authorized_by", "p_operation", "p_payload", "extra", "__proto__"]) {
    equal(await facade.rpc(evidenceName, { ...evidenceArgs, [key]: "extra" }), badArgs);
    equal(calls, []);
  }
  for (const args of [null, [], "invalid", Object.create(evidenceArgs),
    { ...evidenceArgs, [Symbol("extra")]: true }]) {
    equal(await facade.rpc(evidenceName, args as Args), badArgs);
    equal(calls, []);
  }
});

Deno.test("d1_load_automatic_successor_evidence binds every scope field to the captured context", async () => {
  const context = { ...service };
  const { facade, calls } = fixture(context);
  Object.assign(context, { actor: foreign, namespace: foreign, pool: foreign, request_id: foreign });
  for (const key of Object.keys(evidenceArgs)) {
    const args = { ...evidenceArgs, [key]: foreign };
    const before = { ...args };
    equal(await facade.rpc(evidenceName, args), denied);
    equal(args, before);
    equal(calls, []);
  }
  same(await facade.rpc(evidenceName, evidenceArgs), success);
  equal(calls, [[evidenceName, evidenceArgs]]);
});

Deno.test("d1_load_automatic_successor_evidence preserves backend errors and transport rejection without retries", async () => {
  const sqlError = { data: null, error: { code: "22023", message: "automatic_successor_evidence_unavailable" } };
  const transportError = new Error("evidence transport unavailable");
  const { facade, calls } = fixture(service, () => calls.length === 1
    ? Promise.resolve(sqlError) : Promise.reject(transportError));
  same(await facade.rpc(evidenceName, evidenceArgs), sqlError);
  equal(calls, [[evidenceName, evidenceArgs]]);
  await rejects(async () => await facade.rpc(evidenceName, evidenceArgs), (error: unknown) => error === transportError);
  equal(calls, [[evidenceName, evidenceArgs], [evidenceName, evidenceArgs]]);
});

Deno.test("unchanged CustodyDatabase issuance methods accept the facade or the original client", async () => {
  for (const automatic of [true, false]) {
    const { facade, backend, calls } = fixture();
    const db = new CustodyDatabase(automatic ? facade : backend);
    same(await db.registerIssuanceIntent(service.request_id, service.actor), success.data);
    same(await db.reserveIssuanceSequence(service.request_id, service.actor, "123"), success.data);
    same(await db.loadUnsignedTransaction(service.request_id, service.actor), success.data);
    same(await db.saveUnsignedTransaction(service.request_id, service.actor, unsigned.p_unsigned_xdr,
      unsigned.p_transaction_hash), success.data);
    equal(calls, requestCases.slice(0, 4).map(([name, payload]) => automatic
      ? expected(name, payload) : [name, { ...request, ...payload }]));
  }
});
