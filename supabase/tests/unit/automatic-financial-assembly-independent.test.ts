// Independent probe (cb-t34): end-to-end automatic financial assembly.
// Keys are derived inline; no repository fixture files are used.
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { assembleAndRecordAutomaticSnapshot, type AutomaticAssemblyInputs } from "../../functions/d1-custody/automatic-financial-assembly.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";

const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const MAX = 9223372036854775807n;
const rid = (hex: string) => "00000000-0000-4000-8000-" + hex;
const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_financial_assembly_unavailable"]);
  return true;
};
type Asset = { type: "native" } | { type: "issued"; code: string; issuer: string };
const native: Asset = { type: "native" };
const issued = (code: string, issuer: string): Asset => ({ type: "issued", code, issuer });
const scope = { namespace: rid("000000000900"), pool: key(2), actor: key(3) };
const requestId = rid("000000000081");
const anchor = { sequence: 903, hash: "0".repeat(64), closedAt: 1000 };
const record = (n: number, asset: Asset, amount: string, outcome: "success" | "failed" = "success") => ({
  network: "TESTNET", transactionHash: "a".repeat(63) + String(n % 10), source: key(7),
  sequence: String(100 + n), feePayer: key(7), feeChargedStroops: "100", feeBidStroops: "100",
  outcome, ledger: 903, ledgerHash: "f".repeat(64), closedAt: 1000,
  pagingToken: String((903n << 32n) + BigInt(n * 4096)),
  envelopeXdr: "AQID", resultXdr: "AAAA", operationTypes: [1],
  poolOperationSourceIndices: [0],
  raw: { transaction: { payment: { asset: { ...asset }, amountStroops: amount, to: key(2) } } },
  context: { pool: key(2), firstLedger: 900, checkpoint: null },
});
const entry = (id: string, amount: string, asset: Asset = native) => ({
  request_id: id, actor: scope.actor,
  payment: { transaction_hash: "a".repeat(64), operation_id: "1" },
  allocation: { asset: { ...asset }, amount_stroops: amount, beneficiary: key(9), deadline: 1795646847 },
  issuance: { transaction_hash: "b".repeat(64), envelope_hash: "c".repeat(64) },
  inclusion: { sequence: 904 },
  retirement: { sequence: 904 },
  future_refund_fee_stroops: "300",
});
const commitment = (id: string, refund: string) => ({
  kind: "d1_issuance_fee_commitment", revision: 1, request_id: id,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool, authorized_by: scope.actor,
  reservation: { request_id: id, transaction_sequence: "10" },
  issuance_fee_stroops: "100", future_refund_fee_stroops: refund,
  deadline: "2027-01-01T00:00:00Z",
});
const a0 = rid("0000000000a0"), a1 = rid("0000000000a1"), a2 = rid("0000000000a2");
const usd = issued("USD", key(5)), usdLower = issued("usd", key(5));

const inputs = () => ({
  preparation: { request: { deadline: "2027-01-01T00:00:00Z" }, confirmed_at: 1000 },
  unsigned: { transactionHash: "a".repeat(64), reservation: { request_id: requestId, transaction_sequence: "10" } },
  // Commitments arrive unsorted; prior holds must come back ordered.
  feeCommitments: [commitment(a2, "900"), commitment(requestId, "400"), commitment(a0, "300"),
    commitment(a1, "500")],
  historyState: { coverage_complete: true },
  creditState: { discovery_state: {} },
  approvedOperatingCreditStroops: "60000000",
  confirmedPoolFeesSpentStroops: "0",
  evidence: { kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET",
    actor: scope.actor, namespace: scope.namespace, pool: scope.pool, request_id: requestId,
    anchor, history: { first_ledger: 900, cursor: "0", page_count: 1, record_count: 6 },
    entry_count: 3, evidence_hash: "1".repeat(64),
    entries: [entry(a0, "4000000"), entry(a1, "3000000"), entry(a2, "5000000", usd)] },
  creation: { kind: "d1_pool_creation_evidence", revision: 1, namespace: scope.namespace,
    network: "TESTNET", pool: scope.pool, firstLedger: 900, anchor,
    creation: { transactionHash: "b".repeat(64), operationId: "900000000001", operationIndex: 0,
      ledger: 900, closedAt: 1000, funder: key(7), startingBalanceStroops: "100000000" } },
  account: { baseFee: "100", baseReserve: "5000000",
    native: { balance: "100000000", sellingLiabilities: "0" },
    issuedBalances: [
      { code: "USD", issuer: key(5), balance: "7000000", sellingLiabilities: "1000000" },
      { code: "usd", issuer: key(5), balance: "2000000", sellingLiabilities: "0" },
    ],
    account: { subentry_count: 2, num_sponsoring: 5, num_sponsored: 1 },
    anchor, sequence: "10", lastModifiedLedger: 903 },
  historyRecords: [
    record(1, native, "5000000"), record(2, usd, "3000000"), record(3, usd, "2000000"),
    record(4, usdLower, "1000000"), record(5, native, "5000000"),
    record(6, usd, "9999999", "failed"),
  ],
  // Validated exclusions summing exactly at int64.
  operatingCreditExclusions: [
    { amountStroops: "4611686018427387903" }, { amountStroops: "4611686018427387904" },
  ],
  observedAt: 1000, expiresAt: 1030,
} satisfies AutomaticAssemblyInputs);
const receiptRow = (snapshot: unknown) => ({ data: {
  kind: "d1_automatic_financial_observation", revision: 1, request_id: requestId,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool,
  transaction_hash: "a".repeat(64), authorized_by: scope.actor,
  snapshot_hash: "2".repeat(64), snapshot }, error: null });
type Client = Parameters<typeof assembleAndRecordAutomaticSnapshot>[0];
type RpcReply = Awaited<ReturnType<Client["rpc"]>>;
const recorder = (reply?: RpcReply | Error) => {
  const calls: { name: string; params: Record<string, unknown> }[] = [];
  const client: Client = { async rpc(name, params) {
    calls.push({ name, params });
    if (reply instanceof Error) throw reply;
    return reply ?? receiptRow(params.p_snapshot);
  } };
  return { calls, client };
};

// Threats (a),(b),(c),(d),(e) together through the public assembly entry point.
test("full chain: case-only codes, adjacent ids, multi-entry discharge, exclusions at int64", async () => {
  const { calls, client } = recorder();
  const result = await assembleAndRecordAutomaticSnapshot(client, { ...scope, requestId }, inputs());
  const snapshot = result.snapshot as Record<string, unknown>;
  equal(Object.keys(snapshot).length, 21);
  equal(snapshot.principalByAsset, [
    { asset: native, grossStroops: "10000000", dischargedStroops: "7000000", netStroops: "3000000" },
    { asset: usd, grossStroops: "5000000", dischargedStroops: "5000000", netStroops: "0" },
    { asset: usdLower, grossStroops: "1000000", dischargedStroops: "0", netStroops: "1000000" },
  ]);
  equal(snapshot.fees, {
    approvedOperatingCreditStroops: "60000000", actualPoolFeesStroops: "0",
    unissuedRefundOperationIds: [], unissuedRefundHoldStroops: "0",
    priorRefundHolds: [
      { requestId: a0, amountStroops: "300" }, { requestId: a1, amountStroops: "500" },
      { requestId: a2, amountStroops: "900" },
    ],
    priorRefundHoldStroops: "1700",
    currentIssuanceFeeStroops: "100", currentRefundHoldStroops: "400",
  });
  equal(snapshot.budget, {
    currentMinimum: "40000000", otherFutureFees: "1700", newClaimantReserve: "10000000",
    transactionFee: "100", newFutureRefundFee: "400", requiredOperating: "50002200",
    teamCap: "60000000", physicalCap: "97000000", availableOperating: "60000000",
    remainingOperating: "9997800",
  });
  equal(snapshot.successorEvidence, { revision: 1, evidenceHash: "1".repeat(64), entryCount: 3 });
  equal(result.snapshotHash, "2".repeat(64));
  ok(Object.isFrozen(result) && Object.isFrozen(snapshot.principalByAsset));
  ok(Object.isFrozen((snapshot.principalByAsset as unknown[])[0]));
  equal(calls.length, 1);
  equal(calls[0].name, "d1_record_automatic_financial_observation");
  equal(calls[0].params.p_request_id, requestId);
  equal(calls[0].params.p_actor, scope.actor);
  equal(calls[0].params.p_snapshot, snapshot);
});

test("invalid chain inputs fail closed before any persistence call", async () => {
  const run = async (overrides: Partial<AutomaticAssemblyInputs>) => {
    const { calls, client } = recorder();
    await rejects(() => assembleAndRecordAutomaticSnapshot(
      client, { ...scope, requestId }, { ...inputs(), ...overrides }), unavailable);
    equal(calls.length, 0);
  };
  const base = inputs();
  // (a) one stroop of over-discharge on an asset.
  await run({ evidence: { ...base.evidence,
    entries: [...base.evidence.entries, entry(rid("0000000000a3"), "3000001")],
    entry_count: 4 } });
  // (c) a prior discharge without a matching commitment.
  await run({ feeCommitments: base.feeCommitments.filter((c) => c.request_id !== a1) });
  // (b) an entry asset that only differs from a gross asset by case is unknown.
  await run({ evidence: { ...base.evidence,
    entries: [entry(a0, "1", issued("Usd", key(5)))], entry_count: 1 } });
  // (e) exclusion sum one stroop over int64.
  await run({ operatingCreditExclusions: [
    { amountStroops: "4611686018427387903" }, { amountStroops: "4611686018427387904" },
    { amountStroops: "1" }] });
  // (d) budget shortfall at the assembled caps.
  await run({ approvedOperatingCreditStroops: "1000" });
});

test("service-scope denial is preserved and transport failures fail closed", async () => {
  const denied = recorder({ data: null,
    error: { code: "42501", message: "unauthorized_issuance_service_scope" } });
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    denied.client, { ...scope, requestId }, inputs()), (e: unknown) => {
    ok(e instanceof CustodyError);
    equal([e.status, e.code], [403, "unauthorized_issuance_service_scope"]);
    return true;
  });
  const transport = recorder(new Error("transport"));
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    transport.client, { ...scope, requestId }, inputs()), unavailable);
  // A 42501 error with a non-null payload is not a scope denial.
  const odd = recorder({ data: {}, error: { code: "42501", message: "unauthorized_issuance_service_scope" } });
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    odd.client, { ...scope, requestId }, inputs()), unavailable);
});

// Additional edge: aliased (shared-reference) trusted inputs are rejected by the
// detached-copy guard, even when the values are individually well formed.
test("aliased trusted inputs fail closed before persistence", async () => {
  const shared = { type: "native" as const };
  const aliased = [
    { ...record(1, native, "5000000"), raw: { transaction: { payment: { asset: shared, amountStroops: "5000000", to: key(2) } } } },
    { ...record(2, native, "5000000"), raw: { transaction: { payment: { asset: shared, amountStroops: "5000000", to: key(2) } } } },
  ];
  const { calls, client } = recorder();
  await rejects(() => assembleAndRecordAutomaticSnapshot(
    client, { ...scope, requestId }, { ...inputs(), historyRecords: aliased }), unavailable);
  equal(calls.length, 0);
  // Positive control: the identical records with distinct asset objects persist.
  const fresh = aliased.map((r) => ({ ...r, raw: { transaction: { payment: {
    ...r.raw.transaction.payment, asset: { type: "native" as const } } } } }));
  const base = inputs();
  const ok = recorder();
  const result = await assembleAndRecordAutomaticSnapshot(ok.client, { ...scope, requestId }, {
    ...base, historyRecords: fresh,
    evidence: { ...base.evidence, entries: [entry(a0, "4000000"), entry(a1, "3000000")], entry_count: 2 },
    feeCommitments: [commitment(a0, "300"), commitment(a1, "500"), commitment(requestId, "400")],
    account: { ...base.account, issuedBalances: [] },
  });
  equal(ok.calls.length, 1);
  equal((result.snapshot.principalByAsset as unknown[]).length, 1);
});

// Re-verification of fix 2b881c1 (fail-closed money facts in assembly):
// a missing or non-canonical approvedOperatingCreditStroops /
// confirmedPoolFeesSpentStroops must reject — never fabricate "0"
// (a silent zero overstates the team cap: fail-open).
test("fix 2b881c1: missing money facts fail closed, zero persistence calls", async () => {
  for (const field of ["approvedOperatingCreditStroops", "confirmedPoolFeesSpentStroops"] as const) {
    const missing = inputs();
    ok(Reflect.deleteProperty(missing, field));
    const { calls, client } = recorder();
    await rejects(() => assembleAndRecordAutomaticSnapshot(client, { ...scope, requestId }, missing), unavailable);
    equal(calls.length, 0);
  }
});
test("fix 2b881c1: non-canonical money facts fail closed", async () => {
  for (const [field, value] of [
    ["approvedOperatingCreditStroops", "01"],
    ["approvedOperatingCreditStroops", 0],
    ["approvedOperatingCreditStroops", " 5"],
    ["confirmedPoolFeesSpentStroops", "01"],
    ["confirmedPoolFeesSpentStroops", ""],
  ] as const) {
    const malformed = inputs();
    // Simulate a malformed runtime value, including a number, without a cast.
    ok(Reflect.set(malformed, field, value));
    const { calls, client } = recorder();
    await rejects(() => assembleAndRecordAutomaticSnapshot(client, { ...scope, requestId }, malformed), unavailable);
    equal(calls.length, 0);
  }
});
