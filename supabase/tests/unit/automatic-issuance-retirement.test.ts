import { deepStrictEqual as equal, rejects, strictEqual as same } from "node:assert/strict";
import { Account, Asset, Claimant, hash, Keypair, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import { createAutomaticIssuanceRetirement as create, type AutomaticIssuanceRetirementControllerDependencies as Deps } from "../../functions/d1-custody/automatic-issuance-retirement.ts";
import { parseInitialIssuanceOutcome } from "../../functions/d1-custody/initial-issuance-outcome.ts";
import { parseIncludedTransaction } from "../../functions/d1-custody/transaction-observation.ts";

const load = "d1_load_automatic_issuance_retirement", commit = "d1_retire_automatic_issuance_sequence";
const reads = [load, "d1_load_signed_transaction", "d1_load_submission_attempt", "d1_load_issuance_outcome"];
const income = ["d1_load_discovery_state", "source:income", "d1_record_discovery_page"];
const history = ["d1_load_transaction_history_state", "source:history", "d1_record_transaction_page"];
const ready = [...reads, ...income, "clock", ...history, "d1_load_discovery_state", "source:account", "clock", commit];
const unavailable = { code: "automatic_issuance_retirement_unavailable", status: 503 };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (s: string) => s.repeat(64);

// Deterministic public test seeds, expired TESTNET envelope, no network or funds.
function fixture(options: { mode?: "no-attempt" | "unknown" | "failed"; stale?: boolean; partial?: "income" | "history" } = {}) {
  const [key, service, other] = [201, 202, 203].map(n => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)));
  const pool = key.publicKey(), actor = service.publicKey(), namespace = uuid(1), request_id = uuid(2), attempt_id = uuid(3);
  const scope = { actor, pool, namespace, request_id }, binding = { pool, namespace, request_id, revision: 1, network: "TESTNET" };
  const predicate = Claimant.predicateBeforeAbsoluteTime("1300");
  const tx = new TransactionBuilder(new Account(pool, "9007199254740993"), { fee: "500", networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: 1030 } }).addOperation(Operation.createClaimableBalance({ asset: Asset.native(), amount: "2.0000001",
    claimants: [new Claimant(other.publicKey(), predicate), new Claimant(pool, Claimant.predicateNot(predicate))] })).build();
  tx.sign(key); same(tx.timeBounds?.maxTime, "1030");
  const failed = options.mode === "failed", result = xdr.OperationResult.opInner(xdr.OperationResultTr.createClaimableBalance(failed
    ? xdr.CreateClaimableBalanceResult.createClaimableBalanceUnderfunded()
    : xdr.CreateClaimableBalanceResult.createClaimableBalanceSuccess(xdr.ClaimableBalanceId.fromXDR(tx.getClaimableBalanceId(0), "hex"))));
  const ledgerHash = digest("a"), time = "1970-01-01T00:16:40Z", included = { sequence: 10, hash: ledgerHash, closedAt: 1000 };
  const oldHead = { through_ledger: 10, ledger_hash: ledgerHash, closed_at: 1000 }, first_ledger = 8;
  const token = ((10n << 32n) + 4096n).toString(), bytes = tx.toXDR(), transaction_hash = tx.hash().toString("hex");
  const raw = { ledger: { sequence: 10, hash: ledgerHash, closed_at: time }, transaction: { hash: transaction_hash,
    ledger: 10, created_at: time, source_account: pool, source_account_sequence: tx.sequence, fee_account: pool, fee_charged: "123",
    max_fee: "500", successful: !failed, operation_count: 1, paging_token: token, envelope_xdr: bytes,
    result_xdr: new xdr.TransactionResult({ feeCharged: xdr.Int64.fromString("123"), result: failed
      ? xdr.TransactionResultResult.txFailed([result]) : xdr.TransactionResultResult.txSuccess([result]),
    ext: xdr.TransactionResultExt.fromXDR("AAAAAA==", "base64") }).toXDR("base64") } };
  const reservation = { ...binding, kind: "d1_issuance_sequence_reservation", transaction_sequence: tx.sequence,
    observed_account_sequence: "9007199254740993", intent: { ...binding, kind: "d1_issuance_request_intent",
      preparation_input: { request_id, payment: { pool } }, preparation: { revision: 1, state: "allocated", request_id, allocation: {} } } };
  const common = { ...binding, transaction_hash, envelope_hash: hash(Buffer.from(bytes, "base64")).toString("hex") };
  const signed = { ...common, authorized_by: other.publicKey(), kind: "d1_signed_transaction_journal", signed_xdr: bytes,
    reservation, snapshot_hash: digest("b") };
  const attempt = { ...common, authorized_by: actor, kind: "d1_submission_attempt", attempt_id,
    claimed_at: 999, reservation: structuredClone(reservation), snapshot_hash: digest("c") };
  const outcome_hash = digest("d"), outcome = { ...common, authorized_by: pool, kind: "d1_issuance_outcome_journal", attempt_id, outcome_hash,
    observed_outcome: structuredClone(parseInitialIssuanceOutcome(pool, bytes, { ...raw, context: { pool, firstLedger: first_ledger, anchor: included } })) };
  const anchor = { sequence: 12, hash: digest("e"), closedAt: 2000 };
  const observation = { namespace, pool, networkPassphrase: Networks.TESTNET as const, anchor, sequence: tx.sequence, lastModifiedLedger: 10 };
  const account = { ...observation, baseFee: "100", baseReserve: "5000000", native: { balance: "100000000", sellingLiabilities: "0" },
    issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } };
  const receipt = { ...binding, kind: "d1_automatic_issuance_retirement", attempt_id, transaction_hash, outcome_hash,
    reserved_transaction_sequence: tx.sequence, inclusion: included, observation };
  const stored = { receipt: null as unknown, owner: request_id, successor: null as string | null, income: 0, history: 0 };
  const calls: string[] = [], args = { p_actor: actor, p_namespace: namespace, p_pool: pool, p_request_id: request_id };
  const stateBinding = { namespace, network: "TESTNET" as const, pool, revision: 1, first_ledger };
  const head = { through_ledger: 12, ledger_hash: anchor.hash, closed_at: anchor.closedAt };
  let discovery = { ...stateBinding, kind: "d1_discovery_state", checkpoint: { ...oldHead, cursor: "0" }, coverage_complete: true };
  const control = { timeout: false, conflict: false, denied: false, rebound: false, commitRebound: false };
  const reply = (data: unknown) => ({ data, error: null });
  const deps: Deps = {
    client: { async rpc(name, p) {
      if (name === load) {
        calls.push(name); equal(p, args);
        return control.denied ? { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } } : reply(stored.receipt);
      }
      if (name === commit) {
        calls.push(name); equal(p, { ...args, p_observation: observation });
        if (control.conflict) return { data: null, error: { code: "23505", message: "issuance_retirement_evidence_conflict" } };
        stored.receipt = receipt; stored.owner = "";
        if (control.timeout) throw new Error("timed out after write");
        return reply(control.commitRebound ? { ...receipt, outcome_hash: digest("f") } : receipt);
      }
      same(name, "d1_automatic_issuance");
      const { p_operation: operation, p_payload: payload } = p;
      equal(p, { ...args, p_operation: operation, p_payload: payload });
      const op = String(operation); calls.push(op);
      const lookup = (kind: string, body: object) => reply({ ...binding, kind: `d1_${kind}_lookup`, ...body,
        request_id: control.rebound ? uuid(99) : request_id });
      const { mode, partial } = options;
      switch (op) {
        case reads[1]: return lookup("signed_transaction", { transaction: signed });
        case reads[2]: return lookup("submission_attempt", { attempt: mode === "no-attempt" ? null : attempt });
        case reads[3]: return lookup("issuance_outcome", { outcome: mode === "no-attempt" || mode === "unknown" ? null : outcome });
        case income[0]: return reply(discovery);
        case income[2]: {
          const cursor = partial === "income" ? token : "0"; stored.income++;
          discovery = { ...discovery, checkpoint: { ...head, cursor }, coverage_complete: partial !== "income" };
          return reply({ ...bindingWithoutRequest(), kind: "d1_discovery_page", from_cursor: "0", to_cursor: cursor,
            checkpoint_ledger: 12, checkpoint_hash: anchor.hash, page_count: 2, record_count: Number(partial === "income") });
        }
        case history[0]: return reply({ ...stateBinding, kind: "d1_transaction_history_state", income_state: discovery,
          checkpoint: null, coverage_complete: false, page_count: 0, record_count: 0 });
        case history[2]: {
          const count = Number(partial === "history"); stored.history++;
          return reply({ ...stateBinding, kind: "d1_transaction_page", authorized_by: other.publicKey(), page: (payload as Record<string, unknown>).p_page,
            checkpoint: { ...head, cursor: count ? token : "0" }, page_count: 1, page_record_count: count, record_count: count });
        }
        default: throw Error(`unexpected RPC ${op}`);
      }
    } },
    source: {
      async readPage(input) {
        calls.push("source:income"); equal(input, { pool, firstLedger: first_ledger, checkpoint: { ...oldHead, cursor: "0" } });
        const operation = { kind: "quarantined", reason: "unsupported_operation", sdk_type: 14, source: pool,
          confirmed_at: 1000, memo: { type: "none", value: null }, raw: { operation: {}, transaction: raw.transaction } } as const;
        const records = options.partial === "income" ? [{ ledger: 10, transaction_hash, operation_id: token, paging_token: token, operation }] : [];
        return { complete: !records.length, page: { ...head, revision: 1, from_cursor: "0", to_cursor: records.length ? token : "0", records } };
      },
      async readTransactionPageAtCheckpoint(input, from) {
        calls.push("source:history"); equal(input, { pool, firstLedger: first_ledger, checkpoint: { ...head, cursor: "0" } }); same(from, "0");
        const records = options.partial === "history" ? [parseIncludedTransaction({ ...raw, context: { pool, firstLedger: first_ledger, anchor } })] : [];
        return { complete: !records.length, account, page: { ...head, revision: 1, from_cursor: from, to_cursor: records.length ? token : "0", records } };
      },
      async readAccountAtCheckpoint(input) {
        calls.push("source:account"); equal(input, { pool, firstLedger: first_ledger, checkpoint: { ...head, cursor: "0" } });
        return account;
      },
    },
    now: () => { calls.push("clock"); return options.stale ? 2030 : 2029; },
  };
  function bindingWithoutRequest() { return { namespace, network: "TESTNET", pool, revision: 1 }; }
  return { run: create(scope, deps), calls, stored, receipt, request_id, outcome, control };
}

Deno.test("load-first receipt is detached and does not inspect a successor, clock or accounts", async () => {
  const f = fixture({ stale: true }); Object.assign(f.stored, { receipt: f.receipt, owner: "successor", successor: "successor" });
  const before = structuredClone(f.stored), result = await f.run();
  equal(result, { phase: "retired", request_id: f.request_id, receipt: f.receipt }); equal(f.calls, [load]); equal(f.stored, before);
  const dto = (result as { receipt: typeof f.receipt }).receipt;
  same(Object.isFrozen(dto.observation.anchor), true); f.receipt.observation.anchor.sequence = 99; same(dto.observation.anchor.sequence, 12);
});

for (const [mode, phase] of [["no-attempt", "attempt_pending"], ["unknown", "outcome_unknown"], ["failed", "outcome_failed"]] as const) {
  Deno.test(`${mode} remains held without financial refresh`, async () => {
    const f = fixture({ mode }), before = structuredClone(f.stored);
    equal(await f.run(), { phase, request_id: f.request_id }); equal(f.calls, reads); equal(f.stored, before);
  });
}
for (const [options, phase, calls, pages] of [
  [{ partial: "income" }, "discovery_pending", [...reads, ...income], [1, 0]],
  [{ stale: true }, "discovery_pending", [...reads, ...income, "clock"], [1, 0]],
  [{ partial: "history" }, "history_pending", [...reads, ...income, "clock", ...history], [1, 1]],
] as const) {
  Deno.test(`bounded ${phase} (${JSON.stringify(options)})`, async () => {
    const f = fixture(options), before = structuredClone(f.stored);
    equal(await f.run(), { phase, request_id: f.request_id }); equal(f.calls, calls);
    equal(f.stored, { ...before, income: pages[0], history: pages[1] });
  });
}
Deno.test("SDK positive inclusion commits once; an ambiguous write is recovered only by a new load", async () => {
  for (const timeout of [false, true]) {
    const f = fixture(); f.control.timeout = timeout;
    const expected = { phase: "retired", request_id: f.request_id, receipt: f.receipt };
    if (timeout) await rejects(f.run(), unavailable); else equal(await f.run(), expected);
    equal(f.calls, ready); equal(f.stored, { receipt: f.receipt, owner: "", successor: null, income: 1, history: 1 });
    equal(await f.run(), expected); equal(f.calls, [...ready, load]);
  }
});
Deno.test("commit conflict never replays; rebound commit projection is not reported as success", async () => {
  for (const issue of ["conflict", "commitRebound"] as const) {
    const f = fixture(); f.control[issue] = true;
    await rejects(f.run(), issue === "conflict" ? { code: "automatic_issuance_retirement_conflict", status: 409 } : unavailable);
    equal(f.calls, ready);
    equal(f.stored, { receipt: issue === "conflict" ? null : f.receipt, owner: issue === "conflict" ? f.request_id : "", successor: null, income: 1, history: 1 });
  }
});
Deno.test("untrusted RPC shapes, rebound lookup, SDK mismatch and accessors fail before writes", async () => {
  let hooks = 0;
  for (const issue of ["wrong request", "bad sequence", "extra", "getter", "lookup", "forged CB", "journal getter"]) {
    const f = fixture(); const receipt = structuredClone(f.receipt);
    if (issue === "wrong request") receipt.request_id = uuid(99);
    if (issue === "bad sequence") Object.assign(receipt.observation, { sequence: 11 });
    if (issue === "extra") Object.assign(receipt.inclusion, { extra: 1 });
    if (issue === "getter") Object.defineProperty(receipt.observation, "anchor", { get() { hooks++; return f.receipt.observation.anchor; } });
    if (issue === "lookup") f.control.rebound = true;
    if (issue === "forged CB") Object.assign(f.outcome.observed_outcome, { claimableBalanceId: "00000000" + digest("f") });
    if (issue === "journal getter") Object.defineProperty(f.outcome.observed_outcome, "observation", { get() { hooks++; return null; } });
    const calls = issue === "lookup" ? reads.slice(0, 2) : issue === "forged CB" || issue === "journal getter" ? reads : [load];
    if (calls.length === 1) f.stored.receipt = receipt;
    await rejects(f.run(), unavailable); equal(f.calls, calls);
    same(f.stored.receipt, calls.length === 1 ? receipt : null);
    equal([f.stored.owner, f.stored.income, f.stored.history, hooks], [f.request_id, 0, 0, 0]);
  }
});
Deno.test("live-scope denial and argument injection cannot reach other ports", async () => {
  const f = fixture(); f.stored.receipt = f.receipt; f.control.denied = true;
  const before = structuredClone(f.stored);
  const invoke = f.run as (...args: unknown[]) => Promise<unknown>;
  await rejects(invoke({ get observation() { throw Error("unexpected hook"); } }), { code: "invalid_request", status: 400 });
  equal(f.calls, []);
  await rejects(f.run(), { code: "unauthorized_issuance_service_scope", status: 403 });
  equal(f.calls, [load]); equal(f.stored, before);
});
