import { deepStrictEqual as equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { readAutomaticSignedTransaction } from "../../functions/d1-custody/automatic-signed-transaction-journal.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { key } from "../fixtures/automatic-successor-evidence.ts";

const unavailable = (e: unknown) => {
  ok(e instanceof CustodyError);
  equal([e.status, e.code], [503, "automatic_signed_transaction_unavailable"]);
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
const okRow = (override: object = {}): Row => ({ data: {
  kind: "d1_automatic_signed_transaction_lookup", revision: 1, request_id: request,
  namespace: scope.namespace, network: "TESTNET", pool: scope.pool,
  transaction: { ...signed, ...override } }, error: null });

test("reads and validates the exact historical signed receipt", async () => {
  const read = await readAutomaticSignedTransaction(client({ d1_load_automatic_signed_transaction: okRow() }),
    { ...scope, requestId: request });
  equal(read.kind, "d1_automatic_signed_transaction_lookup");
  ok(read.transaction !== null);
  equal(read.transaction!.signed_xdr, xdr);
  equal(read.transaction!.envelope_hash, envelopeHash);
});

test("absent signed transaction is reported as null, not an error", async () => {
  const read = await readAutomaticSignedTransaction(client({ d1_load_automatic_signed_transaction: {
    data: { kind: "d1_automatic_signed_transaction_lookup", revision: 1, request_id: request,
      namespace: scope.namespace, network: "TESTNET", pool: scope.pool, transaction: null }, error: null } }),
    { ...scope, requestId: request });
  equal(read.transaction, null);
});

test("transport errors never retry", async () => {
  await rejects(() => readAutomaticSignedTransaction(
    client({ d1_load_automatic_signed_transaction: new Error("transport") }),
    { ...scope, requestId: request }), unavailable);
  await rejects(() => readAutomaticSignedTransaction(
    client({ d1_load_automatic_signed_transaction: { data: null, error: { code: "XX000", message: "boom" } } }),
    { ...scope, requestId: request }), unavailable);
});

test("malformed receipts fail closed", async () => {
  const base = okRow().data as Record<string, unknown>;
  const cases: unknown[] = [
    null, "x", 42, { nope: true },
    { ...base, extra: 1 },
    { ...base, kind: "d1_signed_transaction_lookup" },
    { ...base, request_id: "00000000-0000-4000-8000-000000000099" },
    { ...base, pool: key(4) },
    { ...base, transaction: "not-an-object" },
    { ...base, transaction: { ...signed, kind: "d1_signed_transaction_journal" } },
    { ...base, transaction: { ...signed, revision: 2 } },
    // Format-level hash corruption inside the receipt is rejected by shape;
    // cross-envelope hash coherence is the submission consumer's join, not
    // this reader's (the lookup envelope carries no hashes of its own).
    { ...base, transaction: { ...signed, snapshot_hash: "not-hex" } },
    { ...base, transaction: { ...signed, envelope_hash: "d".repeat(63) } },
    { ...base, transaction: { ...signed, signed_xdr: "A QID" } },
    { ...base, transaction: { ...signed, signed_xdr: "" } },
    { ...base, transaction: { ...signed, authorized_by: "not-a-key" } },
    { ...base, transaction: { ...signed, reservation: null } },
  ];
  for (const envelope of cases) {
    await rejects(() => readAutomaticSignedTransaction(
      client({ d1_load_automatic_signed_transaction: { data: envelope, error: null } }),
      { ...scope, requestId: request }), unavailable);
  }
});

test("invalid scope never issues an RPC", async () => {
  const boom = client({ d1_load_automatic_signed_transaction: new Error("must not be called") });
  await rejects(() => readAutomaticSignedTransaction(boom, { ...scope, requestId: "nope" }), unavailable);
  await rejects(() => readAutomaticSignedTransaction(boom, { ...scope, requestId: request, namespace: "nope" }), unavailable);
});
