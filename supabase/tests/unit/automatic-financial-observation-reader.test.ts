import { deepStrictEqual as equal, ok, rejects, throws } from "node:assert/strict";
import { test } from "node:test";
import { readAutomaticFinancialObservation } from "../../functions/d1-custody/automatic-financial-observation-reader.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code, e.message], [503, "automatic_financial_observation_unavailable", "automatic_financial_observation_unavailable"]);
  return true;
};
type Row = { data: unknown; error: { code: string; message: string } | null };
const client = (rows: Record<string, Row | Error>) =>
  ({ rpc: (async (name: string, _params: Record<string, unknown>) => {
    const row = rows[name];
    if (row instanceof Error) throw row;
    if (row === undefined) throw new Error("unexpected rpc " + name);
    return row;
  }) as never });

const scope = { namespace: "00000000-0000-4000-8000-000000000900", pool: key(2), actor: key(1) };
const request = "00000000-0000-4000-8000-000000000081";
const transactionHash = "a".repeat(64);
const snapshotHash = "b".repeat(64);
const anchor = { sequence: 903, hash: "0".repeat(64), closedAt: 1000 };
const snapshot = { kind: "d1_automatic_financial_snapshot", revision: 1, namespace: scope.namespace,
  network: "TESTNET", pool: scope.pool, requestId: request, actor: scope.actor, anchor,
  observedAt: 1000, expiresAt: 1030, preparation: {}, unsigned: {}, feeInventory: [], historyState: {},
  creditState: {}, creation: {}, account: {}, successorEvidence: {}, principalByAsset: [], fees: {}, budget: {} };
const observation = { kind: "d1_automatic_financial_observation", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction_hash: transactionHash,
  authorized_by: scope.actor, snapshot_hash: snapshotHash, snapshot };
const okRow = (observationOverride: object = {}): Row => ({ data: {
  kind: "d1_automatic_financial_observation_lookup", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction_hash: transactionHash,
  snapshot_hash: snapshotHash, observation: { ...observation, ...observationOverride } }, error: null });

test("reads and validates the exact historical observation", async () => {
  const read = await readAutomaticFinancialObservation(client({ d1_load_automatic_financial_observation: okRow() }),
    { ...scope, requestId: request, snapshotHash });
  equal(read.kind, "d1_automatic_financial_observation_lookup");
  equal(read.observation.snapshot, snapshot);
  equal(read.observation.authorized_by, scope.actor);
});

test("rejects transport errors without retry", async () => {
  await rejects(() => readAutomaticFinancialObservation(
    client({ d1_load_automatic_financial_observation: new Error("transport") }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
  await rejects(() => readAutomaticFinancialObservation(
    client({ d1_load_automatic_financial_observation: { data: null, error: { code: "XX000", message: "boom" } } }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
});

test("rejects malformed envelopes fail-closed", async () => {
  const base = okRow().data as Record<string, unknown>;
  const cases: unknown[] = [
    null, "x", [], 42, { nope: true },
    { ...base, extra: 1 },
    { ...base, kind: "d1_initial_financial_observation_lookup" },
    { ...base, request_id: "00000000-0000-4000-8000-000000000099" },
    { ...base, namespace: "00000000-0000-4000-8000-000000000099" },
    { ...base, network: "PUBLICNET" },
    { ...base, pool: key(3) },
    { ...base, transaction_hash: "z".repeat(64) },
    { ...base, snapshot_hash: "c".repeat(64) },
    { ...base, observation: null },
    { ...base, observation: { ...observation, kind: "d1_initial_financial_observation" } },
    { ...base, observation: { ...observation, revision: 2 } },
    { ...base, observation: { ...observation, snapshot_hash: "c".repeat(64) } },
    { ...base, observation: { ...observation, authorized_by: "not-a-key" } },
    { ...base, observation: { ...observation, snapshot: { ...snapshot, kind: "d1_initial_financial_snapshot" } } },
    { ...base, observation: { ...observation, snapshot: null } },
    { ...base, observation: { ...observation, snapshot: { ...snapshot, actor: key(3) } } },
  ];
  for (const envelope of cases) {
    await rejects(() => readAutomaticFinancialObservation(
      client({ d1_load_automatic_financial_observation: { data: envelope, error: null } }),
      { ...scope, requestId: request, snapshotHash }), unavailable);
  }
});

test("invalid scope arguments never issue an RPC", async () => {
  const boom = client({ d1_load_automatic_financial_observation: new Error("must not be called") });
  await rejects(() => readAutomaticFinancialObservation(boom, { ...scope, requestId: "nope", snapshotHash }), unavailable);
  await rejects(() => readAutomaticFinancialObservation(boom, { ...scope, requestId: request, snapshotHash: "nothex" }), unavailable);
  await rejects(() => readAutomaticFinancialObservation(boom, { ...scope, requestId: request, snapshotHash: "C".repeat(64) }), unavailable);
  await rejects(() => readAutomaticFinancialObservation(boom, { ...scope, requestId: request, snapshotHash: "b".repeat(64) }), unavailable);
});
