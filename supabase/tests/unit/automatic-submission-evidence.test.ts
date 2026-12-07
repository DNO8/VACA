import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { joinAutomaticSubmissionEvidence } from "../../functions/d1-custody/automatic-submission-evidence.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_submission_evidence_unavailable"]);
  return true;
};
type Row = { data: unknown; error: { code: string; message: string } | null };
const client = (rows: Record<string, Row | Error>) =>
  ({ rpc: (async (name: string, _p: Record<string, unknown>) => {
    const row = rows[name];
    if (row instanceof Error) throw row;
    if (row === undefined) throw new Error("unexpected rpc " + name);
    return row;
  }) as never });

const scope = { namespace: "00000000-0000-4000-8000-000000000900", pool: key(2), actor: key(3) };
const request = "00000000-0000-4000-8000-000000000081";
const xdr = "AQID";
const transactionHash = "a".repeat(64);
const snapshotHash = "b".repeat(64);
const envelopeHash = "c".repeat(64);
const reservation = { request_id: request, transaction_sequence: "10" };
const signed = { kind: "d1_automatic_signed_transaction_journal", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, authorized_by: scope.actor,
  transaction_hash: transactionHash, snapshot_hash: snapshotHash, signed_xdr: xdr,
  envelope_hash: envelopeHash, reservation };
const anchor = { sequence: 903, hash: "0".repeat(64), closedAt: 1000 };
const snapshot = { kind: "d1_automatic_financial_snapshot", revision: 1, namespace: scope.namespace,
  network: "TESTNET", pool: scope.pool, requestId: request, actor: scope.actor, anchor,
  observedAt: 1000, expiresAt: 1030, preparation: {}, unsigned: {}, feeInventory: [], historyState: {},
  creditState: {}, creation: {}, account: {}, successorEvidence: {}, principalByAsset: [], fees: {}, budget: {} };
const observation = { kind: "d1_automatic_financial_observation", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction_hash: transactionHash,
  authorized_by: scope.actor, snapshot_hash: snapshotHash, snapshot };
const signedRow = (override: object = {}): Row => ({ data: {
  kind: "d1_automatic_signed_transaction_lookup", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool,
  transaction: { ...signed, ...override } }, error: null });
const observationRow = (override: object = {}): Row => ({ data: {
  kind: "d1_automatic_financial_observation_lookup", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction_hash: transactionHash,
  snapshot_hash: snapshotHash, observation: { ...observation, ...override } }, error: null });

test("joins signed receipt with its observation: cross-envelope hash coherence", async () => {
  const joined = await joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow(), d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash });
  equal(joined.signed.snapshot_hash, joined.observation.snapshot_hash);
  equal(joined.observation.transaction_hash, joined.signed.transaction_hash);
  ok((joined.observation.snapshot as Record<string, unknown>).actor === scope.actor);
});

test("cross-envelope hash mismatch fails closed", async () => {
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow({ snapshot_hash: "d".repeat(64) }),
      d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow({ transaction_hash: "e".repeat(64) }),
      d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow(),
      d1_load_automatic_financial_observation: observationRow({ snapshot_hash: "f".repeat(64) }) }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
});

test("absent signed transaction fails closed", async () => {
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: { data: {
      kind: "d1_automatic_signed_transaction_lookup", revision: 1, request_id: request,
      namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction: null }, error: null },
      d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
});

test("transport errors never retry; malformed envelopes fail closed", async () => {
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: new Error("transport"),
      d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow(),
      d1_load_automatic_financial_observation: { data: null, error: { code: "XX000", message: "boom" } } }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
  await rejects(() => joinAutomaticSubmissionEvidence(
    client({ d1_load_automatic_signed_transaction: signedRow({ snapshot: undefined as never }),
      d1_load_automatic_financial_observation: observationRow() }),
    { ...scope, requestId: request, snapshotHash }), unavailable);
});

test("invalid scope never issues an RPC", async () => {
  const boom = client({ d1_load_automatic_signed_transaction: new Error("must not be called"),
    d1_load_automatic_financial_observation: new Error("must not be called") });
  await rejects(() => joinAutomaticSubmissionEvidence(boom, { ...scope, requestId: "nope", snapshotHash }), unavailable);
  await rejects(() => joinAutomaticSubmissionEvidence(boom, { ...scope, requestId: request, snapshotHash: "nothex" }), unavailable);
});
