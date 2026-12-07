import { deepStrictEqual as equal, ok } from "node:assert/strict";
import { Account, Asset, hash, Keypair, Memo, Networks, Operation, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import type { AutomaticIssuanceProcessorDependencies } from "../../functions/d1-custody/automatic-issuance-processor.ts";
import { parseDiscoveredOperation } from "../../functions/d1-custody/discovery.ts";
import { parseIncludedTransaction } from "../../functions/d1-custody/transaction-observation.ts";
import type { DiscoveryCheckpoint, PoolAccountObservation } from "../../functions/d1-custody/discovery-source.ts";
import type { DiscoveryState } from "../../functions/d1-custody/discovery-ingestion.ts";

// Stage 5: public RPC results from disposable PostgreSQL 070/072. These strings
// preserve PG JSONB text (including the nested receipt and snapshot) verbatim.
// This is historical synthetic material, not current authority or integrated acceptance.
const pg070 = `{"kind": "d1_automatic_successor_evidence", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "actor": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA", "anchor": {"hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "closedAt": 1795930640, "sequence": 11}, "entries": [], "history": {"cursor": "42949681152", "page_count": 2, "first_ledger": 10, "record_count": 2}, "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "entry_count": 0, "evidence_hash": "3c4a1d7bdf2f00ae250b0163ef3260b62dca74d909f604a47984e05c5ac5c8ed"}`;
const pg072Fresh = `{"kind": "d1_fresh_automatic_financial_observation", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "expires_at": 1795930670, "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "observation": {"kind": "d1_automatic_financial_observation", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "snapshot": {"fees": {"priorRefundHolds": [], "actualPoolFeesStroops": "0", "priorRefundHoldStroops": "0", "currentRefundHoldStroops": "300", "currentIssuanceFeeStroops": "100", "unissuedRefundHoldStroops": "0", "unissuedRefundOperationIds": [], "approvedOperatingCreditStroops": "1000000000"}, "kind": "d1_automatic_financial_snapshot", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "actor": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA", "anchor": {"hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "closedAt": 1795930640, "sequence": 11}, "budget": {"teamCap": "1000000000", "physicalCap": "1000000000", "currentMinimum": "10000000", "transactionFee": "100", "otherFutureFees": "0", "requiredOperating": "20000400", "availableOperating": "1000000000", "newClaimantReserve": "10000000", "newFutureRefundFee": "300", "remainingOperating": "979999600"}, "account": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "anchor": {"hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "closedAt": 1795930640, "sequence": 11}, "native": {"balance": "1100000000", "sellingLiabilities": "0"}, "account": {"num_sponsored": 0, "num_sponsoring": 0, "subentry_count": 0}, "baseFee": "100", "sequence": "42949672960", "baseReserve": "5000000", "issuedBalances": [], "networkPassphrase": "Test SDF Network ; September 2015", "lastModifiedLedger": 10}, "network": "TESTNET", "creation": {"kind": "d1_pool_creation_evidence", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "anchor": {"hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "closedAt": 1795930640, "sequence": 11}, "network": "TESTNET", "creation": {"funder": "GCL7OE22TITJBZZ35MTFK3Y4WFR35ISTFL72DZ3YEQYL5GGA4VUBEVA3", "ledger": 10, "closedAt": 1795930400, "operationId": "42949677057", "operationIndex": 0, "transactionHash": "b0dcb58233b4bbeeab0591805fce7fb690cf27fdbcfc14161d009072f2cea206", "startingBalanceStroops": "1000000000"}, "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "firstLedger": 10}, "revision": 1, "unsigned": {"reservation": {"kind": "d1_issuance_sequence_reservation", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "intent": {"kind": "d1_issuance_request_intent", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "preparation": {"state": "allocated", "revision": 1, "allocation": {"state": "allocated", "payment": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "operation_id": "42949681153", "transaction_hash": "8ac152722d385f869679f28af77712ed34a64d2d94b4cac6ead9150c313faa01"}, "reservation": {"state": "reserved", "request": {"asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "version": 1, "deadline": "2026-11-29T05:38:20Z", "beneficiary": "GAS7YMWEPCS2J6COIVL2ANBOBATYZCBWIG3BJG63BNFJQ2VWYLFXQ5CN", "incident_id": "synthetic-incident"}, "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "reserved_at": "2026-11-29T05:37:21.884Z", "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA"}, "allocated_at": "2026-11-29T05:37:21.888Z", "allocated_amount": "10.0000000"}, "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47"}, "preparation_input": {"ledger": 10, "payment": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "operation_id": "42949681153", "transaction_hash": "8ac152722d385f869679f28af77712ed34a64d2d94b4cac6ead9150c313faa01"}, "request": {"asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "version": 1, "deadline": "2026-11-29T05:38:20Z", "beneficiary": "GAS7YMWEPCS2J6COIVL2ANBOBATYZCBWIG3BJG63BNFJQ2VWYLFXQ5CN", "incident_id": "synthetic-incident"}, "memo_hash": "37992c7ca8d604eb2544e88439735e744865896c11f7e79c9609bd1c05841ed6", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "confirmed_at": 1795930400, "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA"}}, "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "transaction_sequence": "42949672961", "observed_account_sequence": "42949672960"}, "transactionHash": "740015aa575cbc1a1fd5ad80a7ed8b3f13283ca78f77428f6e0d0a21b598dca0"}, "expiresAt": 1795930670, "namespace": "11111111-1111-4111-8111-111111111111", "requestId": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "observedAt": 1795930640, "creditState": {"kind": "d1_operating_credit_state", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "set_hash": "041f715b798410b8de9bd85661f3ef2c71c74c16016099dd3596cbdbfbc192db", "namespace": "11111111-1111-4111-8111-111111111111", "receipt_count": 1, "discovery_state": {"kind": "d1_discovery_state", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "checkpoint": {"cursor": "42949681153", "closed_at": 1795930640, "ledger_hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "through_ledger": 11}, "first_ledger": 10, "coverage_complete": true}}, "preparation": {"ledger": 10, "payment": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "operation_id": "42949681153", "transaction_hash": "8ac152722d385f869679f28af77712ed34a64d2d94b4cac6ead9150c313faa01"}, "request": {"asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "version": 1, "deadline": "2026-11-29T05:38:20Z", "beneficiary": "GAS7YMWEPCS2J6COIVL2ANBOBATYZCBWIG3BJG63BNFJQ2VWYLFXQ5CN", "incident_id": "synthetic-incident"}, "memo_hash": "37992c7ca8d604eb2544e88439735e744865896c11f7e79c9609bd1c05841ed6", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "confirmed_at": 1795930400, "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA"}, "feeInventory": [{"kind": "d1_issuance_fee_commitment", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "deadline": "2026-11-29T05:38:20Z", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "reservation": {"kind": "d1_issuance_sequence_reservation", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "intent": {"kind": "d1_issuance_request_intent", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "preparation": {"state": "allocated", "revision": 1, "allocation": {"state": "allocated", "payment": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "operation_id": "42949681153", "transaction_hash": "8ac152722d385f869679f28af77712ed34a64d2d94b4cac6ead9150c313faa01"}, "reservation": {"state": "reserved", "request": {"asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "version": 1, "deadline": "2026-11-29T05:38:20Z", "beneficiary": "GAS7YMWEPCS2J6COIVL2ANBOBATYZCBWIG3BJG63BNFJQ2VWYLFXQ5CN", "incident_id": "synthetic-incident"}, "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "reserved_at": "2026-11-29T05:37:21.884Z", "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA"}, "allocated_at": "2026-11-29T05:37:21.888Z", "allocated_amount": "10.0000000"}, "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47"}, "preparation_input": {"ledger": 10, "payment": {"pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "operation_id": "42949681153", "transaction_hash": "8ac152722d385f869679f28af77712ed34a64d2d94b4cac6ead9150c313faa01"}, "request": {"asset": {"type": "native"}, "donor": "GCP7MICNMG2ZVHTBV7OWJ7PSSS76RILGQ65AKOECHOSZ3NWLPMQ77MPX", "amount": "10.0000000", "version": 1, "deadline": "2026-11-29T05:38:20Z", "beneficiary": "GAS7YMWEPCS2J6COIVL2ANBOBATYZCBWIG3BJG63BNFJQ2VWYLFXQ5CN", "incident_id": "synthetic-incident"}, "memo_hash": "37992c7ca8d604eb2544e88439735e744865896c11f7e79c9609bd1c05841ed6", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "confirmed_at": 1795930400, "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA"}}, "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "transaction_sequence": "42949672961", "observed_account_sequence": "42949672960"}, "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA", "issuance_fee_stroops": "100", "future_refund_fee_stroops": "300"}], "historyState": {"kind": "d1_transaction_history_state", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "checkpoint": {"cursor": "42949681152", "closed_at": 1795930640, "ledger_hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "through_ledger": 11}, "page_count": 2, "first_ledger": 10, "income_state": {"kind": "d1_discovery_state", "pool": "GBUEMDV66OYTQFSOY76YMEHJLAAN65MY64HS6LVH3NIXFLDU5PAUJMDM", "network": "TESTNET", "revision": 1, "namespace": "11111111-1111-4111-8111-111111111111", "checkpoint": {"cursor": "42949681153", "closed_at": 1795930640, "ledger_hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "through_ledger": 11}, "first_ledger": 10, "coverage_complete": true}, "record_count": 2, "coverage_complete": true}, "principalByAsset": [{"asset": {"type": "native"}, "netStroops": "100000000", "grossStroops": "100000000", "dischargedStroops": "0"}], "successorEvidence": {"revision": 1, "entryCount": 0, "evidenceHash": "3c4a1d7bdf2f00ae250b0163ef3260b62dca74d909f604a47984e05c5ac5c8ed"}}, "namespace": "11111111-1111-4111-8111-111111111111", "request_id": "c6f55f31-e15d-4210-ae81-d59d58e7ac47", "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA", "snapshot_hash": "7d4782325375c3d832909f191ddcf549271dd2acb966d40d6645365dfb54a565", "transaction_hash": "740015aa575cbc1a1fd5ad80a7ed8b3f13283ca78f77428f6e0d0a21b598dca0"}, "validated_at": 1795930644, "authorized_by": "GCGUVPQHJ7XZEKOTWRA572SPTD4ALMNCWOQGVZSFQEHP5TTX7VIEJ3HA", "snapshot_hash": "7d4782325375c3d832909f191ddcf549271dd2acb966d40d6645365dfb54a565", "transaction_hash": "740015aa575cbc1a1fd5ad80a7ed8b3f13283ca78f77428f6e0d0a21b598dca0"}`;
const observationMarker = '"observation": ';
const pg072Observation = pg072Fresh.slice(pg072Fresh.indexOf(observationMarker) + observationMarker.length,
  pg072Fresh.lastIndexOf(', "validated_at": '));
const capturedUnsignedXdr = "AAAAAgAAAABoRg6+87E4Fk7H/YYQ6VgA33WY9w8vLqfbUXKsdOvBRAAAAGQAAAAKAAAAAQAAAAEAAAAAawu6EAAAAABrC7pLAAAAAAAAAAEAAAAAAAAADgAAAAAAAAAABfXhAAAAAAIAAAAAAAAAACX8MsR4paT4TkVXoDQuCCeMiDZBthSb2wtKmGq2wst4AAAABAAAAABrC7pMAAAAAAAAAABoRg6+87E4Fk7H/YYQ6VgA33WY9w8vLqfbUXKsdOvBRAAAAAMAAAABAAAABAAAAABrC7pMAAAAAAAAAAA=";

function ownJson(value: unknown): void {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return;
  ok(value !== null && typeof value === "object");
  const array = Array.isArray(value);
  equal(Object.getPrototypeOf(value), array ? Array.prototype : Object.prototype);
  const keys = Reflect.ownKeys(value);
  if (array) equal(keys, [...Array.from({ length: value.length }, (_, i) => String(i)), "length"]);
  for (const key of keys) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    ok(typeof key === "string" && field?.enumerable && "value" in field);
    ownJson(field.value);
  }
}

// Public synthetic seeds only. The intercepted POST and all XDR use expired Testnet bounds.
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 221));
const pool = signer.publicKey();
const [actor, team, donor, beneficiary] = [222, 223, 224, 225].map(n => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey());
const namespace = "11111111-1111-4111-8111-111111111111";
export const request_id = "22222222-2222-4222-8222-222222222222";
const legacyRequestId = request_id;
const service = { actor, namespace, pool };
const lens = { revision: 1 as const, namespace, pool, network: "TESTNET" as const };
const iso = (n: number) => new Date(n * 1000).toISOString().replace(".000Z", "Z");
type Anchor = { sequence: number; hash: string; closedAt: number };
const incident_id = "synthetic-incident", digest = hash(Buffer.from("vaca.d1.donation.v1\n" + incident_id));
const amount = "10.0000000", startingBalance = "100.0000000";
const checkpoint = (a: Anchor, cursor: string) => ({ cursor, through_ledger: a.sequence, ledger_hash: a.hash, closed_at: a.closedAt });
function observe(tx: Transaction, a: Anchor, position: number, result: xdr.OperationResultTr, successful = true, anchor = a) {
  const operations = [xdr.OperationResult.opInner(result)];
  return parseIncludedTransaction({ context: { pool, firstLedger: 10, anchor }, ledger: { sequence: a.sequence, hash: a.hash, closed_at: iso(a.closedAt) },
    transaction: { hash: tx.hash().toString("hex"), ledger: a.sequence, created_at: iso(a.closedAt), source_account: tx.source,
      source_account_sequence: tx.sequence, fee_account: tx.source, fee_charged: "100", max_fee: tx.fee, successful, operation_count: 1,
      paging_token: String((BigInt(a.sequence) << 32n) + BigInt(position) * 4096n), envelope_xdr: tx.toXDR(),
      result_xdr: new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString("100"),
        result: successful ? xdr.TransactionResultResult.txSuccess(operations) : xdr.TransactionResultResult.txFailed(operations),
        ext: xdr.TransactionResultExt.fromXDR("AAAAAA==", "base64") }).toXDR("base64") } });
}
function incoming(source: string, memo: Memo, operation: xdr.Operation, maxTime: number) {
  return new TransactionBuilder(new Account(source, "1"), { networkPassphrase: Networks.TESTNET, fee: "100", memo,
    timebounds: { minTime: 0, maxTime } }).addOperation(operation).build();
}

// Keep the original synthetic regression scenario for legacy assertions; it
// never backs the captured automatic financial path or supplies it an attempt.
export interface AutomaticFixtureTransport {
  readonly signed: () => Readonly<Record<string, unknown>> | null;
  readonly reply: (request: RequestInit, signed: Readonly<Record<string, unknown>>) => Response | Promise<Response>;
}
export function fixture(replayCapture = false, automaticTransport?: AutomaticFixtureTransport) {
  const captured = replayCapture ? JSON.parse(pg072Observation).snapshot : null;
  const request_id: string = captured?.requestId ?? legacyRequestId;
  const identity = { ...lens, request_id };
  const confirmed: number = captured?.preparation.confirmed_at ?? 731, clock: number = captured?.observedAt ?? 733;
  const birthLedger = { sequence: 10, hash: "a".repeat(64), closedAt: confirmed };
  const anchor: Anchor = captured?.anchor ?? birthLedger;
  const later = { sequence: anchor.sequence + 1, hash: "b".repeat(64), closedAt: clock + 1 };
  const maxTime = captured ? confirmed : 1030;
  const birth = observe(incoming(team, Memo.text("D1OPS"), Operation.createAccount({ destination: pool, startingBalance }), maxTime), birthLedger, 1,
    xdr.OperationResultTr.createAccount(xdr.CreateAccountResult.createAccountSuccess()), true, anchor);
  const deposit = observe(incoming(donor, Memo.hash(digest), Operation.payment({ destination: pool, asset: Asset.native(), amount }), maxTime), birthLedger, 2,
    xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()), true, anchor);
  const token = (tx: typeof birth) => String(BigInt(tx.pagingToken) + 1n);
  const creditId = token(birth), operation_id = token(deposit), transaction_hash = deposit.transactionHash;
  const hint = { transaction_hash, operation_id, incident_id };
  const baseOp = (tx: typeof birth) => ({ id: token(tx), paging_token: token(tx), transaction_hash: tx.transactionHash,
    transaction_successful: true, source_account: tx.source, created_at: iso(confirmed) });
  const payOp = { ...baseOp(deposit), type: "payment", type_i: 1, from: donor, to: pool, asset_type: "native", amount };
  const discovered = (operation: unknown, tx: typeof birth) => parseDiscoveredOperation({ pool, anchor, operation, transaction: tx.raw.transaction });
  const birthOp = discovered({ ...baseOp(birth), type: "create_account", type_i: 0, funder: team, account: pool, starting_balance: startingBalance }, birth);
  const payment = { transaction_hash, operation_id, donor, pool, asset: { type: "native" as const }, amount };
  const proof = { ...payment, confirmed_at: confirmed, ledger: 10, memo_hash: digest.toString("hex") };
  const request = { version: 1 as const, incident_id, donor, beneficiary, asset: payment.asset, amount, deadline: iso(confirmed + 300) };
  const preparation = { revision: 1, state: "allocated", request_id, allocation: { state: "allocated", payment, allocated_amount: amount,
    allocated_at: captured?.unsigned.reservation.intent.preparation.allocation.allocated_at ?? iso(clock),
    reservation: { state: "reserved", reserved_at: captured?.unsigned.reservation.intent.preparation.allocation.reservation.reserved_at ?? iso(clock),
      authorized_by: actor, request_id, request } } };
  const intent = { ...identity, kind: "d1_issuance_request_intent", preparation,
    preparation_input: { request_id, authorized_by: actor, payment, request, confirmed_at: confirmed, ledger: 10, memo_hash: proof.memo_hash } };
  const observedSequence: string = captured?.account.sequence ?? "2";
  const reservation = { ...identity, kind: "d1_issuance_sequence_reservation", intent, observed_account_sequence: observedSequence,
    transaction_sequence: (BigInt(observedSequence) + 1n).toString() };
  if (captured) equal(reservation, captured.unsigned.reservation);
  const events: string[] = [], mutations: string[] = [], calls: Array<[string, Record<string, unknown>]> = [];
  const modes = { partialIncome: false, ambiguous: false, deny: "", wrongNamespace: false,
    include: "" as "" | "success" | "failed", present: false, drift: false };
  let discovery: DiscoveryState = { ...lens, kind: "d1_discovery_state", first_ledger: 10, coverage_complete: false,
    checkpoint: captured ? null : checkpoint(anchor, creditId) };
  const discoveryPages = new Map<string, unknown>();
  let txCheckpoint: DiscoveryCheckpoint | null = null, txComplete = false, txPages = 0;
  const records: (typeof birth)[] = [];
  type Row = Record<string, unknown>;
  let credit: unknown = null, unsigned: Row | null = null, fee: Row | null = null, signed: Row | null = null;
  let attempt: Row | null = null, financial: Row | null = null, outcome: Row | null = null;
  let automaticObservation: string | null = null;
  let admitted = false, included: ReturnType<typeof observe> | undefined, cbId = "";
  const current = () => modes.include ? later : anchor;
  const history = () => ({ ...lens, kind: "d1_transaction_history_state", first_ledger: 10,
    income_state: discovery, checkpoint: txCheckpoint, coverage_complete: txComplete && txCheckpoint?.through_ledger === discovery.checkpoint?.through_ledger,
    page_count: txPages, record_count: records.length });
  const creditState = () => ({ ...lens, kind: "d1_operating_credit_state", discovery_state: discovery,
    receipt_count: captured ? Number(credit !== null) : 1, set_hash: captured?.creditState.set_hash ?? "c".repeat(64) });
  const mutate = <T>(name: string, value: T) => { mutations.push(name); return value; };
  const lookup = (kind: string, fields: Row) => ({ ...identity, kind: "d1_" + kind + "_lookup", ...fields });
  const denied = () => ({ data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } });
  const unavailableObservation = () => ({ data: null, error: { code: "22023", message: "automatic_financial_observation_unavailable" } });
  const success = (data: unknown) => ({ data: JSON.parse(JSON.stringify(data)), error: null });
  const dependencies = {
    ...service, firstLedger: 10, operatingCreditOperationId: creditId, teamFunders: [team], now: () => clock,
    loadPoolSigner: (requested: string) => {
      equal(requested, pool); events.push("key");
      if (captured) throw Error("U1 key boundary: no signer returned");
      return signer;
    },
    client: { async rpc(name: string, args: Row) {
      if (captured) ownJson(args);
      calls.push([name, structuredClone(args)]);
      if (captured) {
        const owner = { p_request_id: request_id, p_actor: actor };
        switch (name) {
          case "d1_load_automatic_successor_evidence": {
            equal(args, { ...owner, p_namespace: namespace, p_pool: pool });
            events.push(name);
            if (modes.deny === name) return denied();
            equal([history(), creditState()], [captured.historyState, captured.creditState]);
            return success(JSON.parse(pg070));
          }
          case "d1_record_automatic_financial_observation":
          case "d1_record_fresh_automatic_financial_observation": {
            equal(args, { ...owner, p_snapshot: args.p_snapshot });
            events.push(name);
            if (modes.deny === name) return denied();
            // No synthetic hash/receipt for any altered snapshot, and no legacy fallback.
            equal([history(), creditState(), fee, unsigned?.transaction_hash], [captured.historyState,
              captured.creditState, captured.feeInventory[0], captured.unsigned.transactionHash]);
            equal(args.p_snapshot, captured, "snapshot must match the actual 072 request");
            const fresh = name === "d1_record_fresh_automatic_financial_observation";
            if ((fresh || automaticObservation === null) && clock >= captured.expiresAt) return unavailableObservation();
            automaticObservation ??= mutate("d1_record_automatic_financial_observation", pg072Observation);
            return success(JSON.parse(fresh ? pg072Fresh : automaticObservation));
          }
          case "d1_load_automatic_signed_transaction":
          case "d1_load_automatic_submission_attempt":
            equal(args, owner); events.push(name);
            if (modes.deny === name) return denied();
            return success(name === "d1_load_automatic_signed_transaction"
              ? lookup("automatic_signed_transaction", { transaction: null })
              : lookup("automatic_submission_attempt", { attempt: null }));
          case "d1_record_automatic_signed_transaction":
            equal(args, { ...owner, p_snapshot_hash: args.p_snapshot_hash, p_signed_xdr: args.p_signed_xdr });
            ok(typeof args.p_snapshot_hash === "string" && typeof args.p_signed_xdr === "string");
            events.push(name);
            throw Error("U1 has no captured signed transaction");
          case "d1_claim_automatic_submission_attempt":
            equal(args, { ...owner, p_snapshot_hash: args.p_snapshot_hash, p_attempt_id: args.p_attempt_id });
            ok(typeof args.p_snapshot_hash === "string" && typeof args.p_attempt_id === "string");
            events.push(name);
            throw Error("U1 has no captured claim");
        }
      }
      let data: unknown;
      if (name === "d1_prepare_automatic") {
        events.push("admission");
        equal(args, { p_actor: actor, p_namespace: namespace, p_pool: pool, p_incident_id: incident_id, p_proof: proof });
        if (modes.deny === "admission") return denied();
        if (!admitted) admitted = mutate("admission", true);
        return { data: structuredClone(preparation), error: null };
      }
      equal(name, "d1_automatic_issuance");
      const op = String(args.p_operation), p = args.p_payload as Row;
      equal(args, { p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id, p_operation: op, p_payload: p });
      for (const key of ["p_authorized_by", "p_namespace", "p_request_id"]) equal(Object.hasOwn(p, key), false);
      events.push(op); if (modes.deny === op) return denied();
      if (captured && ["d1_record_initial_financial_observation", "d1_record_fresh_initial_financial_observation",
        "d1_record_signed_transaction", "d1_claim_submission_attempt", "d1_record_issuance_outcome"].includes(op)) {
        throw Error("Unexpected legacy write on captured automatic path: " + op);
      }
      switch (op) {
        case "d1_load_issuance_outcome": data = lookup("issuance_outcome", { outcome }); if (modes.wrongNamespace) Object.assign(data as Row, { namespace: request_id }); break;
        case "d1_load_submission_attempt": data = lookup("submission_attempt", { attempt }); break;
        case "d1_load_discovery_state": data = discovery; break;
        case "d1_record_discovery_page": {
          const page = p.p_page as { records: unknown[]; from_cursor: string; to_cursor: string };
          const key = `${page.from_cursor}:${current().sequence}:${current().hash}`;
          if (discoveryPages.has(key)) { data = discoveryPages.get(key); break; }
          discovery = mutate(op, { ...discovery, coverage_complete: !page.records.length, checkpoint: checkpoint(current(), page.to_cursor) });
          data = { ...lens, kind: "d1_discovery_page", from_cursor: page.from_cursor, to_cursor: page.to_cursor, checkpoint_ledger: current().sequence,
            checkpoint_hash: current().hash, page_count: discoveryPages.size + 1, record_count: page.records.length };
          discoveryPages.set(key, data); break;
        }
        case "d1_load_transaction_history_state": data = history(); break;
        case "d1_record_transaction_page": {
          const page = p.p_page as { records: typeof records; to_cursor: string };
          if (!(history().coverage_complete && !page.records.length)) { mutate(op, ++txPages); records.push(...page.records); }
          txComplete = !page.records.length; txCheckpoint = checkpoint(current(), page.to_cursor);
          data = { ...lens, kind: "d1_transaction_page", first_ledger: 10, authorized_by: actor, page, checkpoint: txCheckpoint,
            page_count: txPages, record_count: records.length, page_record_count: page.records.length }; break;
        }
        case "d1_list_transaction_records":
          if (captured) equal(p, { p_after: "0", p_limit: 100 });
          data = { ...lens, kind: "d1_transaction_records", from_cursor: p.p_after,
            next_cursor: txCheckpoint!.cursor, has_more: false, records, history_state: history() }; break;
        case "d1_load_operating_credit": equal(p, { p_operation_id: creditId }); data = { ...lens, kind: "d1_operating_credit_lookup", operation_id: creditId, receipt: credit }; break;
        case "d1_record_operating_credit": data = credit = mutate(op, { kind: "d1_operating_credit_observation", revision: 1, authorized_by: actor, observation: p.p_observation }); break;
        case "d1_load_operating_credit_state": data = creditState(); break;
        case "d1_list_operating_credits":
          if (captured) equal(p, { p_after: "0", p_limit: 100 });
          data = { ...lens, kind: "d1_operating_credits", from_cursor: p.p_after, next_cursor: creditId,
            has_more: false, receipts: [credit], credit_state: creditState() }; break;
        case "d1_load_unsigned_transaction": data = lookup("unsigned_transaction", { reservation: unsigned ? reservation : null, transaction: unsigned }); break;
        case "d1_register_issuance_intent": data = mutate(op, intent); break;
        case "d1_reserve_issuance_sequence": equal(p, { p_observed_account_sequence: observedSequence }); data = mutate(op, reservation); break;
        case "d1_save_unsigned_transaction":
          if (captured) equal(p, { p_unsigned_xdr: capturedUnsignedXdr, p_transaction_hash: captured.unsigned.transactionHash });
          data = unsigned = mutate(op, { ...identity, kind: "d1_unsigned_transaction_journal", reservation,
            deadline: request.deadline, transaction_sequence: reservation.transaction_sequence, unsigned_xdr: p.p_unsigned_xdr,
            transaction_hash: p.p_transaction_hash }); break;
        case "d1_load_issuance_fee_commitments": data = lookup("issuance_fee_commitment", { reservation, commitment: fee, commitments: fee ? [fee] : [] }); break;
        case "d1_record_issuance_fee_commitment": equal(p, { p_issuance_fee_stroops: "100", p_future_refund_fee_stroops: "300" });
          data = fee = mutate(op, { ...identity, kind: "d1_issuance_fee_commitment", reservation, authorized_by: actor,
            deadline: request.deadline, issuance_fee_stroops: "100", future_refund_fee_stroops: "300" }); break;
        case "d1_record_fresh_initial_financial_observation": {
          const snapshot = p.p_snapshot as Row, fields = { ...identity, authorized_by: actor, transaction_hash: unsigned!.transaction_hash, snapshot_hash: "e".repeat(64) };
          financial ??= { ...fields, kind: "d1_initial_financial_observation", snapshot };
          data = mutate(op, { ...fields, kind: "d1_fresh_initial_financial_observation", validated_at: clock, expires_at: snapshot.expiresAt, observation: financial }); break;
        }
        case "d1_load_initial_financial_observation": data = lookup("initial_financial_observation", { transaction_hash: unsigned!.transaction_hash,
          snapshot_hash: p.p_snapshot_hash, observation: financial }); break;
        case "d1_load_signed_transaction": data = lookup("signed_transaction", { transaction: signed }); break;
        case "d1_record_signed_transaction": data = signed = mutate(op, { ...identity, kind: "d1_signed_transaction_journal", reservation, authorized_by: actor,
          transaction_hash: unsigned!.transaction_hash, snapshot_hash: p.p_snapshot_hash, signed_xdr: p.p_signed_xdr,
          envelope_hash: hash(Buffer.from(String(p.p_signed_xdr), "base64")).toString("hex") }); break;
        case "d1_claim_submission_attempt": {
          const claimed = !attempt;
          attempt ??= mutate(op, { ...identity, kind: "d1_submission_attempt", reservation, authorized_by: actor,
            transaction_hash: signed!.transaction_hash, envelope_hash: signed!.envelope_hash, snapshot_hash: p.p_snapshot_hash, attempt_id: p.p_attempt_id, claimed_at: clock });
          data = { kind: "d1_submission_claim", revision: 1, claimed, attempt }; break;
        }
        case "d1_record_issuance_outcome": data = outcome = mutate(op, { ...identity, kind: "d1_issuance_outcome_journal", authorized_by: actor,
          attempt_id: attempt!.attempt_id, transaction_hash: signed!.transaction_hash, envelope_hash: signed!.envelope_hash,
          outcome_hash: "d".repeat(64), observed_outcome: p.p_observed_outcome }); break;
        default: throw Error("Unexpected journal operation: " + op);
      }
      // JSON models the detached, non-aliasing wire representation of SQL JSONB.
      return { data: JSON.parse(JSON.stringify(data)), error: null };
    } },
    source: {
      async readPage({ checkpoint: saved }) {
        events.push("income");
        const from = saved?.cursor ?? "0", pending = modes.partialIncome && from === creditId;
        const next = captured && from === "0" ? [birthOp, discovered(payOp, deposit)] : pending ? [discovered(payOp, deposit)] : [];
        const page = { revision: 1 as const, from_cursor: from, to_cursor: next.at(-1)?.paging_token ?? from,
          through_ledger: current().sequence, ledger_hash: current().hash, closed_at: current().closedAt, records: next };
        return { page, complete: next.length === 0 };
      },
      async readTransactionPageAtCheckpoint(context, from) {
        events.push("history"); equal(context.checkpoint, discovery.checkpoint);
        if (modes.include && !included) {
          const tx = TransactionBuilder.fromXDR(String(signed!.signed_xdr), Networks.TESTNET); ok(tx instanceof Transaction);
          const success = modes.include === "success";
          cbId = tx.getClaimableBalanceId(0);
          included = observe(tx, later, 1, xdr.OperationResultTr.createClaimableBalance(success ?
            xdr.CreateClaimableBalanceResult.createClaimableBalanceSuccess(xdr.ClaimableBalanceId.fromXDR(cbId, "hex")) :
            xdr.CreateClaimableBalanceResult.createClaimableBalanceUnderfunded()), success);
        }
        const next = [birth, deposit, ...(included ? [included] : [])].filter(r => BigInt(r.pagingToken) > BigInt(from)).map(r =>
          parseIncludedTransaction({ context: { ...r.context, anchor: current() }, ledger: r.raw.ledger, transaction: r.raw.transaction }));
        return { complete: !next.length, page: { revision: 1, from_cursor: from, to_cursor: next.at(-1)?.pagingToken ?? from,
          through_ledger: current().sequence, ledger_hash: current().hash, closed_at: current().closedAt, records: next }, account: account() };
      },
      async readOperationAtCheckpoint(_context, id) { events.push("credit"); equal(id, creditId); return birthOp; },
      async readAccountAtCheckpoint() { events.push("account"); return account(); },
    },
    fetcher: async (input, init) => {
      const url = new URL(String(input)); equal(url.origin, "https://horizon-testnet.stellar.org");
      const options = init as RequestInit | undefined;
      if (options?.method === "POST") {
        events.push("POST"); equal(url.pathname, "/transactions");
        if (captured) {
          // Opt-in U3 transport observes the actual automatic journal. The
          // default captured U1 fixture still cannot dispatch or seed a winner.
          if (!automaticTransport) throw Error("U1 transport must not post");
          const saved = automaticTransport.signed(); ok(saved);
          equal(options.headers, { "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
          equal([options.redirect, options.credentials], ["error", "omit"]);
          ok(options.signal instanceof AbortSignal && !options.signal.aborted);
          equal(options.body, new URLSearchParams({ tx: String(saved.signed_xdr) }).toString());
          const tx = TransactionBuilder.fromXDR(String(saved.signed_xdr), Networks.TESTNET);
          ok(tx instanceof Transaction); equal(tx.hash().toString("hex"), saved.transaction_hash);
          return await automaticTransport.reply(options, saved);
        }
        const tx = TransactionBuilder.fromXDR(new URLSearchParams(String(options.body)).get("tx")!, Networks.TESTNET);
        ok(tx instanceof Transaction); equal(tx.timeBounds?.maxTime, "1030"); equal(tx.toXDR(), signed!.signed_xdr);
        if (modes.ambiguous) throw Error("synthetic connection lost");
        return Response.json({ hash: signed!.transaction_hash, successful: true });
      }
      const path = url.pathname + url.search; events.push(path);
      if (path === `/operations/${operation_id}`) return Response.json(payOp);
      if (path === `/transactions/${transaction_hash}`) return Response.json({ ...deposit.raw.transaction, memo_type: "hash", memo: digest.toString("base64") });
      if (path === "/") return Response.json({ network_passphrase: Networks.TESTNET, history_latest_ledger: later.sequence });
      if (path === "/ledgers?limit=1&order=desc") return Response.json({ _embedded: { records: [{ sequence: later.sequence, hash: later.hash, closed_at: iso(later.closedAt) }] } });
      equal(path, `/claimable_balances/${cbId}`);
      return modes.present ? Response.json({ id: cbId, asset: "native", amount, last_modified_ledger: 11,
        claimants: [{ destination: beneficiary, predicate: { abs_before: request.deadline } },
          { destination: pool, predicate: { not: { abs_before: request.deadline } } }] }) : new Response(null, { status: 404 });
    },
  } satisfies AutomaticIssuanceProcessorDependencies;
  function account(): PoolAccountObservation {
    if (captured) return structuredClone(captured.account);
    return { pool, networkPassphrase: Networks.TESTNET, anchor: modes.drift ? later : current(),
      sequence: observedSequence, lastModifiedLedger: 10, baseFee: "100", baseReserve: "5000000", native: { balance: "1100000000", sellingLiabilities: "0" },
      issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } };
  }

  // Only the old processor's source-omitting creation check uses global fetch.
  // The direct payment and submission transports remain separately injected.
  async function withCreationFetch<T>(run: () => Promise<T>): Promise<T> {
    ok(captured);
    const previous = globalThis.fetch;
    const accountPath = `/accounts/${pool}`;
    const decimal = (stroops: string) => {
      const padded = stroops.padStart(8, "0");
      return `${padded.slice(0, -7)}.${padded.slice(-7)}`;
    };
    const resources: ReadonlyArray<readonly [string, unknown]> = [
      ["/", { network_passphrase: Networks.TESTNET, history_elder_ledger: birthLedger.sequence, history_latest_ledger: anchor.sequence }],
      [accountPath, { id: pool, account_id: pool, sequence: observedSequence, last_modified_ledger: captured.account.lastModifiedLedger,
        ...captured.account.account, balances: [{ asset_type: "native", balance: decimal(captured.account.native.balance),
          selling_liabilities: decimal(captured.account.native.sellingLiabilities), buying_liabilities: "0.0000000" }],
        signers: [{ type: "ed25519_public_key", key: pool, weight: 1 }], thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 } }],
      ["/ledgers?limit=1&order=desc", { _embedded: { records: [{ sequence: anchor.sequence, hash: anchor.hash, closed_at: iso(anchor.closedAt),
        base_fee_in_stroops: Number(captured.account.baseFee), base_reserve_in_stroops: Number(captured.account.baseReserve) }] } }],
    ];
    let index = 0;
    globalThis.fetch = (input, init) => {
      const resource = resources[index];
      ok(resource && typeof input === "string" && input === "https://horizon-testnet.stellar.org" + resource[0],
        "unexpected global fetch URL/input or request order");
      const signal = init && "signal" in init ? init.signal : undefined;
      equal(init, { method: "GET", redirect: "error", credentials: "omit", signal });
      ok(signal instanceof AbortSignal && !signal.aborted);
      index++;
      return Promise.resolve(Response.json(resource[1]));
    };
    try { return await run(); }
    finally { globalThis.fetch = previous; }
  }
  return { dependencies, hint, modes, calls, events, mutations, request_id, withCreationFetch, attempt: () => structuredClone(attempt),
    paymentPaths: [`/operations/${operation_id}`, `/transactions/${transaction_hash}`] };
}
