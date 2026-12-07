import { deepStrictEqual as equal, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { hash, StrKey } from "@stellar/stellar-sdk";
import { TestnetPayments } from "../../functions/d1-custody/adapters.ts";
import {
  type AutomaticPreparationDependencies,
  createAutomaticPreparation,
} from "../../functions/d1-custody/automatic-preparation.ts";
import { CustodyError, type VerifiedPayment } from "../../functions/d1-custody/handler.ts";

const address = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const [actor, pool, donor, beneficiary, unrelatedAdmin] = [1, 2, 3, 4, 5].map(address);
const namespace = "00000000-0000-4000-8000-000000000001";
const requestId = "00000000-0000-4000-8000-000000000002";
const service = { actor, namespace, pool };
const hint = {
  transaction_hash: "a".repeat(64), operation_id: "25372965977739265", incident_id: "fixture-incident",
};
const memo = hash(Buffer.from("vaca.d1.donation.v1\nfixture-incident"));
const payment = {
  transaction_hash: hint.transaction_hash, operation_id: hint.operation_id, donor, pool,
  asset: { type: "issued", code: "USD", issuer: address(6) } as const, amount: "900719925.4740993",
};
const proof: VerifiedPayment = { ...payment, confirmed_at: 1577836800, ledger: 900, memo_hash: memo.toString("hex") };
const op = {
  id: hint.operation_id, transaction_hash: hint.transaction_hash, type: "payment", transaction_successful: true,
  from: donor, source_account: donor, to: pool, asset_type: "credit_alphanum4", asset_code: payment.asset.code,
  asset_issuer: payment.asset.issuer, amount: payment.amount,
};
const tx = {
  hash: hint.transaction_hash, successful: true, operation_count: 1, ledger: 900,
  created_at: "2020-01-01T00:00:00Z", memo_type: "hash", memo: memo.toString("base64"),
};
const horizon = "https://horizon-testnet.stellar.org";
const urls = [`${horizon}/operations/${hint.operation_id}`, `${horizon}/transactions/${hint.transaction_hash}`];
const receipt = {
  revision: 1, state: "allocated", request_id: requestId,
  allocation: {
    state: "allocated", allocated_at: "2020-01-01T00:00:01.125+00:00", payment, allocated_amount: payment.amount,
    reservation: {
      state: "reserved", reserved_at: "2020-01-01T00:00:01.125+00:00", request_id: requestId, authorized_by: actor,
      request: { version: 1, incident_id: hint.incident_id, donor, beneficiary, asset: payment.asset,
        amount: payment.amount, deadline: "2020-01-01T00:05:00Z" },
    },
  },
};
const success = { data: receipt, error: null };
const call = ["d1_prepare_automatic", {
  p_actor: actor, p_namespace: namespace, p_pool: pool, p_incident_id: hint.incident_id, p_proof: proof,
}];

function reader(operation: unknown = op, transaction: unknown = tx) {
  const reads: string[] = [];
  const payments = new TestnetPayments((input, init) => {
    const url = String(input);
    reads.push(url);
    equal(init && "redirect" in init && init.redirect, "error");
    if (url === urls[0]) return Promise.resolve(Response.json(operation));
    if (url === urls[1]) return Promise.resolve(Response.json(transaction));
    throw new Error("unexpected fetch");
  });
  return { payments, reads };
}

type Rpc = AutomaticPreparationDependencies["client"]["rpc"];
function fixture(source = reader(), respond: Rpc = () => Promise.resolve(success), context = service) {
  const calls: unknown[] = [];
  const prepare = createAutomaticPreparation(context, {
    payments: source.payments,
    client: { rpc: (name, args) => { calls.push([name, args]); return respond(name, args); } },
  });
  return { prepare, reads: source.reads, calls };
}

function rejected(result: Promise<unknown>, code: string, status: number) {
  return rejects(result, (error: unknown) =>
    error instanceof CustodyError && error.code === code && error.message === code && error.status === status);
}

Deno.test("only exact payment lookup hints are accepted before any reads or writes", async () => {
  const { prepare, reads, calls } = fixture();
  for (const notification of [null, [], {}, { ...hint, transaction_hash: "A".repeat(64) },
    { ...hint, operation_id: 123 }, { ...hint, operation_id: "01" }, { ...hint, incident_id: " incident" },
    { ...hint, incident_id: "x".repeat(257) },
    ...Object.entries({ amount: payment.amount, beneficiary, authorized_by: unrelatedAdmin, request_id: requestId,
      deadline: receipt.allocation.reservation.request.deadline, wallet: unrelatedAdmin, actor: unrelatedAdmin,
      namespace, pool, donor, ledger: 900, confirmed_at: 1577836800, verifiedPayment: proof })
      .map(([key, value]) => ({ ...hint, [key]: value }))]) {
    await rejected(prepare(notification), "invalid_request", 400);
    equal([reads, calls], [[], []]);
  }
});

Deno.test("verified Testnet payment fields are forwarded exactly as the full SQL proof", async () => {
  const { prepare, reads, calls } = fixture();
  equal(await prepare(hint), receipt);
  equal(reads, urls);
  equal(calls, [call]);
});

Deno.test("malformed, unconfirmed or wrong-operation Horizon proofs never reach SQL", async () => {
  for (const source of [reader({ ...op, amount: 900719925.4740993 }), reader({ ...op, type: "path_payment_strict_send" }),
    reader({ ...op, id: "124" }), reader({ ...op, transaction_hash: "b".repeat(64) }),
    reader({ ...op, transaction_successful: false }), reader(op, { ...tx, successful: false }),
    reader(op, { ...tx, operation_count: 2 }), reader(op, { ...tx, created_at: "2020-02-30T00:00:00Z" })]) {
    const { prepare, reads, calls } = fixture(source);
    await rejected(prepare(hint), "unsupported_payment", 422);
    equal(reads, urls);
    equal(calls, []);
  }
});

Deno.test("verified proof must bind the exact hinted identity, incident memo and server pool", async () => {
  for (const source of [reader({ ...op, to: address(7) }), reader(op, { ...tx, memo: Buffer.alloc(32).toString("base64") })]) {
    const { prepare, reads, calls } = fixture(source);
    await rejected(prepare(hint), "payment_mismatch", 422);
    equal(reads, urls);
    equal(calls, []);
  }
  for (const patch of [{ transaction_hash: "b".repeat(64) }, { operation_id: "124" }]) {
    const reads: unknown[] = [], calls: unknown[] = [];
    const prepare = createAutomaticPreparation(service, {
      payments: { payment: (...args) => { reads.push(args); return Promise.resolve({ ...proof, ...patch }); } },
      client: { rpc: (...args) => { calls.push(args); return Promise.resolve(success); } },
    });
    await rejected(prepare(hint), "payment_mismatch", 422);
    equal(reads, [[hint.transaction_hash, hint.operation_id]]);
    equal(calls, []);
  }
});

Deno.test("authority stays bound to the authenticated service, not an admin or wallet", async () => {
  const context = { ...service };
  const { prepare, reads, calls } = fixture(reader(), () => Promise.resolve(success), context);
  Object.assign(context, { actor: unrelatedAdmin, pool: donor, namespace: requestId });
  await rejected(prepare({ ...hint, authorized_by: unrelatedAdmin }), "invalid_request", 400);
  equal([reads, calls], [[], []]);
  equal(await prepare(hint), receipt);
  equal([reads, calls], [urls, [call]]);
});

Deno.test("only a matching canonical allocated receipt counts as persisted preparation", async () => {
  const { allocation } = receipt;
  const { reservation } = allocation;
  for (const data of [null, [], {}, { ...receipt, revision: "1" }, { ...receipt, state: "pending" },
    { ...receipt, state: "issued" }, { ...receipt, cb_id: "unexpected" }, { ...receipt, request_id: namespace },
    { ...receipt, allocation: {} }, { ...receipt, allocation: { ...allocation, allocated_amount: "1.0000000" } },
    { ...receipt, allocation: { ...allocation, payment: { ...payment, operation_id: "124" } } },
    { ...receipt, allocation: { ...allocation, reservation: { ...reservation, authorized_by: unrelatedAdmin } } },
    { ...receipt, allocation: { ...allocation, reservation: { ...reservation,
      request: { ...reservation.request, incident_id: "another-incident" } } } },
    { ...receipt, allocation: { ...allocation, reservation: { ...reservation,
      request: { ...reservation.request, deadline: "2020-01-01T00:05:01Z" } } } }]) {
    const { prepare, reads, calls } = fixture(reader(), () => Promise.resolve({ data, error: null }));
    await rejected(prepare(hint), "automatic_preparation_unknown", 503);
    equal([reads, calls], [urls, [call]]);
  }
});

Deno.test("receipt calendar validation preserves leap years, offsets and microseconds", async () => {
  for (const [stamp, valid] of [
    ["2024-02-29T23:59:59.123456-03:00", true],
    ["2000-02-29T00:00:00.000001+14:00", true],
    ["1900-02-29T00:00:00Z", false],
    ["2100-02-29T00:00:00Z", false],
    ["2023-02-29T00:00:00Z", false],
    ["2024-04-31T00:00:00Z", false],
  ] as const) {
    for (const field of ["allocated_at", "reserved_at"] as const) {
      const data = structuredClone(receipt);
      if (field === "allocated_at") data.allocation.allocated_at = stamp;
      else data.allocation.reservation.reserved_at = stamp;
      const { prepare, reads, calls } = fixture(reader(), () => Promise.resolve({ data, error: null }));
      if (valid) equal(await prepare(hint), data);
      else await rejected(prepare(hint), "automatic_preparation_unknown", 503);
      equal([reads, calls], [urls, [call]]);
    }
  }
});

Deno.test("RPC denial is distinct from uncertainty; no retry until explicit same-proof replay", async () => {
  for (const [error, status] of [
    [{ code: "42501", message: "unauthorized_issuance_service_scope" }, 403],
    [{ code: "22023", message: "deadline_expired" }, 410],
  ] as const) {
    const { prepare, reads, calls } = fixture(reader(), () => Promise.resolve({ data: null, error }));
    await rejected(prepare(hint), error.message, status);
    equal([reads, calls], [urls, [call]]);
  }
  const unreliable: Rpc[] = [
    () => Promise.reject(new Error("transport.")),
    () => Promise.resolve({ data: receipt, error: { message: "deadline_expired" } }),
  ];
  for (const respond of unreliable) {
    let attempts = 0;
    const { prepare, reads, calls } = fixture(reader(), (name, args) =>
      ++attempts === 1 ? respond(name, args) : Promise.resolve(success));
    await rejected(prepare(hint), "automatic_preparation_unknown", 503);
    equal([reads, calls, attempts], [urls, [call], 1]);
    equal(await prepare(hint), receipt); // The original proof is years old; SQL alone decides expiry/replay.
    equal([reads, calls, attempts], [[...urls, ...urls], [call, call], 2]);
  }
});

Deno.test("preserve: direct manual proof reader still returns plain native payment proof", async () => {
  const { payments, reads } = reader({ ...op, asset_type: "native", amount: "2.0000001" });
  equal(await payments.payment(hint.transaction_hash, hint.operation_id),
    { ...proof, asset: { type: "native" }, amount: "2.0000001" });
  equal(reads, urls);
});
