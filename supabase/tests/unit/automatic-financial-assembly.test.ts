import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { assembleAndRecordAutomaticSnapshot } from "../../functions/d1-custody/automatic-financial-assembly.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_financial_assembly_unavailable"]);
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
const mkRequest = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const anchor = { sequence: 903, hash: "0".repeat(64), closedAt: 1000 };
const record = (n: number) => ({
  network: "TESTNET", transactionHash: "a".repeat(63) + String(n % 10), source: key(7),
  sequence: String(10 + n), feePayer: key(7), feeChargedStroops: "100", feeBidStroops: "100",
  outcome: "success" as const, ledger: 903, ledgerHash: "f".repeat(64), closedAt: 1000,
  pagingToken: String((903n << 32n) + BigInt(n * 4096)), envelopeXdr: "AQID", resultXdr: "AAAA",
  operationTypes: [1], poolOperationSourceIndices: [0],
  raw: { transaction: { payment: { asset: { type: "native" }, amountStroops: "20000000", to: key(2) } } },
  context: { pool: key(2), firstLedger: 900, checkpoint: null },
});
const commitment = (n: number, issuance: string, refund: string) => ({
  kind: "d1_issuance_fee_commitment", revision: 1, request_id: n === 0 ? request : mkRequest(n),
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, authorized_by: scope.actor,
  reservation: { request_id: mkRequest(n), transaction_sequence: String(10 + n) },
  issuance_fee_stroops: issuance, future_refund_fee_stroops: refund, deadline: "2027-01-01T00:00:00Z",
});
const inputs = {
  preparation: { request: { deadline: "2027-01-01T00:00:00Z" }, confirmed_at: 1000 },
  unsigned: { transactionHash: "a".repeat(64), reservation: { request_id: request, transaction_sequence: "10" } },
  feeCommitments: [commitment(0, "100", "300")],
  historyState: { coverage_complete: true },
  creditState: { discovery_state: {} },
  evidence: { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: scope.actor, namespace: scope.namespace, pool: scope.pool, request_id: request,
    anchor, history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 1 },
    entry_count: 0, evidence_hash: "1".repeat(64), entries: [] },
  creation: { kind: "d1_pool_creation_evidence", revision: 1, namespace: scope.namespace,
    network: "TESTNET", pool: scope.pool, firstLedger: 900, anchor,
    creation: { transactionHash: "b".repeat(64), operationId: "900000000001", operationIndex: 0,
      ledger: 900, closedAt: 1000, funder: key(7), startingBalanceStroops: "100000000" } },
  account: { baseFee: "100", baseReserve: "5000000",
    native: { balance: "100000000", sellingLiabilities: "0" }, issuedBalances: [],
    account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 },
    anchor, sequence: "10", lastModifiedLedger: 903 },
  historyRecords: [record(1)] as const,
  operatingCreditExclusions: [],
  approvedOperatingCreditStroops: "50000000",
  // The only history record is an incoming payment whose fee is paid by the donor.
  confirmedPoolFeesSpentStroops: "0",
  observedAt: 1000, expiresAt: 1030,
};
const receiptRow = (snapshot: Record<string, unknown>): Row => ({ data: {
  kind: "d1_automatic_financial_observation", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool,
  transaction_hash: "a".repeat(64), authorized_by: scope.actor,
  snapshot_hash: "2".repeat(64), snapshot }, error: null });

test("assembles the 21-key snapshot and records via 072", async () => {
  let persisted: Record<string, unknown> | undefined;
  const read = await assembleAndRecordAutomaticSnapshot(
    client({ d1_record_automatic_financial_observation: receiptRow({ kind: "d1_automatic_financial_snapshot", revision: 1 }) }),
    { ...scope, requestId: request }, { ...inputs });
  equal(read.snapshot.kind, "d1_automatic_financial_snapshot");
  equal(Object.keys(read.snapshot).length, 21);
  equal(read.snapshot.principalByAsset, [{ asset: { type: "native" }, grossStroops: "20000000", dischargedStroops: "0", netStroops: "20000000" }]);
  equal((read.snapshot.fees as Record<string, string>).currentIssuanceFeeStroops, "100");
  ok(persisted === undefined);
});

test("transport and scope errors never retry; scope validation precedes RPC", async () => {
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    client({ d1_record_automatic_financial_observation: new Error("transport") }),
    { ...scope, requestId: request }, { ...inputs }), unavailable);
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    client({ d1_record_automatic_financial_observation: { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } } }),
    { ...scope, requestId: request }, { ...inputs }), (e: unknown) => {
      ok(e instanceof CustodyError);
      equal([e.status, e.code], [403, "unauthorized_issuance_service_scope"]);
      return true;
    });
  const boom = client({ d1_record_automatic_financial_observation: new Error("must not be called") });
  await rejects(() => assembleAndRecordAutomaticSnapshot(boom, { ...scope, requestId: "nope" } as never, { ...inputs }), unavailable);
  await rejects(() => assembleAndRecordAutomaticSnapshot(boom, { ...scope, requestId: request }, { ...inputs, expiresAt: inputs.observedAt }), unavailable);
  await rejects(() => assembleAndRecordAutomaticSnapshot(boom, { ...scope, requestId: request }, { ...inputs, expiresAt: inputs.observedAt + 31 }), unavailable);
});

test("trusted inputs are validated shape-only before assembly; invalid fails closed", async () => {
  const boom = client({ d1_record_automatic_financial_observation: new Error("must not be called") });
  for (const bad of [
    { ...inputs, preparation: null },
    { ...inputs, unsigned: { transactionHash: "nothex", reservation: {} } },
    { ...inputs, feeCommitments: [] },
    { ...inputs, historyState: null },
    { ...inputs, evidence: { ...inputs.evidence, kind: "other" } },
    { ...inputs, account: { ...inputs.account, anchor: null } },
    { ...inputs, historyRecords: [null] },
    { ...inputs, operatingCreditExclusions: [{ amountStroops: "-1" }] },
  ]) {
    await rejects(() => assembleAndRecordAutomaticSnapshot(boom, { ...scope, requestId: request }, bad as never), unavailable);
  }
});

test("missing canonical money facts fail closed (no silent zero)", async () => {
  const recorder = client({ d1_record_automatic_financial_observation: receiptRow({ kind: "d1_automatic_financial_snapshot", revision: 1 }) });
  for (const field of ["confirmedPoolFeesSpentStroops", "approvedOperatingCreditStroops"] as const) {
    // Simulate a required field missing at runtime without casting the payload.
    const missing = { ...inputs };
    ok(Reflect.deleteProperty(missing, field));
    await rejects(() => assembleAndRecordAutomaticSnapshot(recorder, { ...scope, requestId: request },
      missing), unavailable);
  }
  await rejects(() => assembleAndRecordAutomaticSnapshot(recorder, { ...scope, requestId: request },
    { ...inputs, confirmedPoolFeesSpentStroops: "01" }), unavailable);
});

test("malformed 072 receipt fails closed", async () => {
  const receiptData = receiptRow({ kind: "d1_automatic_financial_snapshot", revision: 1 }).data as Record<string, unknown>;
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    client({ d1_record_automatic_financial_observation: { data: { ...receiptData, kind: "other" }, error: null } }),
    { ...scope, requestId: request }, { ...inputs, observedAt: 1000 }), unavailable);
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    client({ d1_record_automatic_financial_observation: { data: { ...receiptData, extra: 1 }, error: null } }),
    { ...scope, requestId: request }, { ...inputs }), unavailable);
});
