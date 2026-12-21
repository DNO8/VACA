import { Keypair, Networks, StrKey, Transaction, TransactionBuilder, hash } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import { CustodyDatabase, TestnetPayments } from "./adapters.ts";
import { createAutomaticPreparation, type AutomaticPreparationServiceContext } from "./automatic-preparation.ts";
import { createAutomaticIssuanceRpc } from "./automatic-issuance-rpc.ts";
import { CustodyError } from "./handler.ts";
import { HorizonDiscoverySource, type DiscoveryCheckpoint } from "./discovery-source.ts";
import { DiscoveryDatabase, ingestDiscoveryPage } from "./discovery-ingestion.ts";
import { TransactionHistoryDatabase, ingestTransactionPage } from "./transaction-ingestion.ts";
import { OperatingCreditDatabase, recordOperatingCredit } from "./operating-credit-journal.ts";
import { createIssuanceCoordinator } from "./issuance-coordinator.ts";
import { IssuanceFeeCommitmentDatabase } from "./issuance-fee-commitment.ts";
import { submitAuthorizedAutomaticIssuance, submitInitialIssuance } from "./initial-issuance-submission.ts";
import { AUTOMATIC_SUBMISSION_DISPOSITION, readAutomaticSubmissionHistory } from "./automatic-issuance-submission.ts";
import { createAutomaticSuccessorEvidence } from "./automatic-successor-evidence.ts";
import { readOperatingCredits } from "./operating-credit-reader.ts";
import { calculateOriginalObligations } from "./original-obligations.ts";
import { parseInitialIssuanceOutcome } from "./initial-issuance-outcome.ts";
import { validateUnsignedTransaction } from "./unsigned-transaction.ts";
import type { GrossPrincipalRow } from "./automatic-gross-principal.ts";
// Cutover ACTIVE (owner urgent authorization): the automatic financial path
// (072 assembly -> 073 sign -> 073 one-shot claim) replaces the legacy
// initial-issuance submission for new automatic issuances.
const AUTOMATIC_FINANCIAL_CUTOVER = true;
import { withInitialSubmissionAuthorization } from "./initial-submission-authorization.ts";
import { recordInitialIssuanceOutcome } from "./initial-issuance-outcome-journal.ts";
import { readTransactionHistory } from "./transaction-history-reader.ts";
import { observePoolCreation } from "./pool-creation-eligibility.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type Source = Pick<HorizonDiscoverySource, "readPage" | "readTransactionPageAtCheckpoint" |
  "readOperationAtCheckpoint" | "readAccountAtCheckpoint">;
export interface AutomaticIssuanceProcessorDependencies extends AutomaticPreparationServiceContext {
  readonly client: Client;
  readonly firstLedger: number;
  readonly operatingCreditOperationId: string;
  readonly teamFunders: readonly string[];
  readonly fetcher: typeof fetch;
  readonly now: () => number;
  readonly loadPoolSigner: Parameters<typeof submitInitialIssuance>[1]["loadPoolSigner"];
  readonly source?: Source;
}
export interface AutomaticIssuanceNotification {
  readonly transaction_hash: string;
  readonly operation_id: string;
  readonly incident_id: string;
}
export type AutomaticIssuanceProgress = Readonly<{ request_id: string; phase:
  | "discovery_pending" | "history_pending" | "submission_acknowledged" | "submission_unknown"
  | "attempt_pending" | "issuance_failed" | "included_unobserved" | "cb_observed" }>;

const unavailable = () => new CustodyError("automatic_issuance_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function field(value: unknown, key: string): unknown {
  return object(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}
// Traverse only the already validated admission shape; never invoke journal accessors.
function matches(expected: unknown, actual: unknown): boolean {
  if (!object(expected)) return expected === actual;
  return object(actual) && Reflect.ownKeys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => matches(value, field(actual, key)));
}
function sameData(a: unknown, b: unknown, depth = 0): boolean {
  if (a === null || typeof a !== "object") return a === b;
  if (depth > 40 || b === null || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Reflect.ownKeys(a);
  return keys.length === Reflect.ownKeys(b).length && keys.every(key => {
    if (typeof key !== "string") return false;
    const left = Object.getOwnPropertyDescriptor(a, key), right = Object.getOwnPropertyDescriptor(b, key);
    return left !== undefined && right !== undefined && Object.hasOwn(left, "value") && Object.hasOwn(right, "value") &&
      left.enumerable === right.enumerable && sameData(left.value, right.value, depth + 1);
  });
}
function decimalAmount(amount: unknown): bigint {
  check(typeof amount === "string" && /^(0|[1-9][0-9]{0,11})\.[0-9]{7}$/.test(amount));
  const result = BigInt(amount.replace(".", ""));
  check(result > 0n && result <= 9223372036854775807n);
  return result;
}
function sameAnchor(a: DiscoveryCheckpoint, b: DiscoveryCheckpoint): boolean {
  return a.through_ledger === b.through_ledger && a.ledger_hash === b.ledger_hash && a.closed_at === b.closed_at;
}
const historicalReads = new Set(["d1_load_submission_attempt", "d1_load_signed_transaction",
  "d1_load_unsigned_transaction", "d1_load_initial_financial_observation"]);
const freshness = Object.freeze({ maximumAgeSeconds: 30, futureToleranceSeconds: 2 });

/** Internal post-authentication composition; never establishes service identity itself. */
export function createAutomaticIssuanceProcessor(dependencies: AutomaticIssuanceProcessorDependencies):
  (notification: unknown, canContinue?: () => boolean) => Promise<AutomaticIssuanceProgress> {
  const { actor, namespace, pool, client, firstLedger, operatingCreditOperationId, fetcher, now, loadPoolSigner } = dependencies;
  const teamFunders = Object.freeze([...dependencies.teamFunders]);
  check(StrKey.isValidEd25519PublicKey(actor) && StrKey.isValidEd25519PublicKey(pool) && actor !== pool &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(namespace) &&
    Number.isSafeInteger(firstLedger) && firstLedger > 0 && firstLedger <= 4294967295 &&
    /^[1-9][0-9]{0,19}$/.test(operatingCreditOperationId) && BigInt(operatingCreditOperationId) <= 18446744073709551615n &&
    (BigInt(operatingCreditOperationId) >> 32n) >= BigInt(firstLedger) && teamFunders.length > 0 &&
    new Set(teamFunders).size === teamFunders.length && teamFunders.every(f => f !== pool && StrKey.isValidEd25519PublicKey(f)) &&
    typeof fetcher === "function" && typeof now === "function" && typeof loadPoolSigner === "function");
  const horizon = new HorizonDiscoverySource(fetcher);
  const provider = dependencies.source ?? horizon;
  const source: Source = Object.freeze({
    readPage: provider.readPage.bind(provider),
    readTransactionPageAtCheckpoint: provider.readTransactionPageAtCheckpoint.bind(provider),
    readOperationAtCheckpoint: provider.readOperationAtCheckpoint.bind(provider),
    readAccountAtCheckpoint: provider.readAccountAtCheckpoint.bind(provider),
  });
  const scope = Object.freeze({ actor, namespace, pool });
  const transport: Client = Object.freeze({ rpc: client.rpc.bind(client) });
  const prepare = createAutomaticPreparation(scope, { client: transport, payments: new TestnetPayments(fetcher) });

  return async (notification, canContinue) => {
    const transaction_hash = field(notification, "transaction_hash"), operation_id = field(notification, "operation_id");
    const incident_id = field(notification, "incident_id");
    if (!object(notification) || Reflect.ownKeys(notification).length !== 3 ||
      typeof transaction_hash !== "string" || typeof operation_id !== "string" || typeof incident_id !== "string") {
      throw new CustodyError("invalid_request", 400);
    }
    const hint: AutomaticIssuanceNotification = { transaction_hash, operation_id, incident_id };
    const { request_id, allocation } = await prepare(hint);
    const { payment, reservation: { request } } = structuredClone(allocation);
    const dispatcher = createAutomaticIssuanceRpc({ ...scope, request_id }, transport);
    const bound = { namespace, pool, requestId: request_id, authenticatedAdmin: actor };
    const args = { p_request_id: request_id, p_authorized_by: actor };
    const progress = (phase: AutomaticIssuanceProgress["phase"]): AutomaticIssuanceProgress => Object.freeze({ request_id, phase });
    let denied = false, claimStarted = false;
    function checkIntent(intent: unknown) {
      const input = field(intent, "preparation_input");
      check(field(intent, "namespace") === namespace && field(input, "request_id") === request_id &&
        field(input, "authorized_by") === actor && matches(payment, field(input, "payment")) && matches(request, field(input, "request")));
    }
    function checkScope(data: unknown) {
      check(field(data, "pool") === pool && field(data, "namespace") === namespace && field(data, "network") === "TESTNET");
    }
    const journal: Client = { async rpc(name, parameters) {
      if (denied) throw new CustodyError("unauthorized_issuance_service_scope", 403);
      if (name === "d1_claim_submission_attempt") claimStarted = true;
      const result = await dispatcher.rpc(name, parameters);
      const data = field(result, "data"), error = field(result, "error");
      if (data === null && field(error, "code") === "42501" && field(error, "message") === "unauthorized_issuance_service_scope") denied = true;
      if (error === null) {
        if (name === "d1_load_discovery_state" || name === "d1_load_transaction_history_state") {
          checkScope(data); check(field(data, "first_ledger") === firstLedger);
        } else if (name === "d1_load_operating_credit") checkScope(data);
        else if (name === "d1_register_issuance_intent") checkIntent(data);
        else if (name === "d1_load_unsigned_transaction") {
          checkScope(data);
          const saved = field(data, "reservation");
          if (saved !== null) checkIntent(field(saved, "intent"));
        }
      }
      return result;
    } };
    async function lookup(name: "issuance_outcome" | "submission_attempt", key: "outcome" | "attempt") {
      const reply = await journal.rpc(`d1_load_${name}`, args), data = field(reply, "data");
      check(field(reply, "error") === null && object(data) && Reflect.ownKeys(data).length === 7);
      checkScope(data);
      const value = field(data, key);
      check(field(data, "kind") === `d1_${name}_lookup` && field(data, "revision") === 1 &&
        field(data, "request_id") === request_id && (value === null || object(value)));
      return value;
    }

    try {
      const outcome = await lookup("issuance_outcome", "outcome");
      const attempt = await lookup("submission_attempt", "attempt");
      check(outcome === null || attempt !== null);
      const automaticScope = { ...scope, requestId: request_id };
      const configuration = { ...bound, ...freshness, source, now, loadPoolSigner };
      let attemptedHash: unknown;
      if (AUTOMATIC_FINANCIAL_CUTOVER && (attempt === null || field(attempt, "kind") === "d1_automatic_submission_attempt")) {
        // Read the unchanged standalone RPCs before any financial assembly. This
        // also sees historical split-store rows absent from the shared lookup.
        const stored = await readAutomaticSubmissionHistory(transport, automaticScope);
        if (attempt !== null) check(stored !== null && sameData(stored.attempt, attempt));
        if (stored?.attempt === null) return progress("submission_unknown");
        attemptedHash = stored?.submission.transactionHash;
      } else if (attempt !== null && outcome === null) {
        // Only validated historical attempts can advance reconciliation coverage.
        const never = (): never => { throw unavailable(); };
        const gate = await withInitialSubmissionAuthorization({ async rpc(name, parameters) {
          check(historicalReads.has(name)); return await journal.rpc(name, parameters);
        } }, { ...configuration, now: never, loadPoolSigner: never, source: { readAccountAtCheckpoint: never } }, never);
        check(!gate.invoked); attemptedHash = gate.attempt.transaction_hash;
      }
      if (outcome === null) {
        const discovery = new DiscoveryDatabase(journal, namespace, actor);
        // Only a fresh turn may advance one more acknowledged page per journal.
        // A short page never proves coverage; a validated empty page still must.
        const fresh = attempt === null && attemptedHash === undefined;
        let income = await ingestDiscoveryPage(discovery, source);
        if (fresh && !income.completeAtAnchor && income.receipt.record_count < 50 && canContinue?.()) {
          income = await ingestDiscoveryPage(discovery, source);
        }
        if (!income.completeAtAnchor) return progress("discovery_pending");
        const transactions = new TransactionHistoryDatabase(journal, namespace, actor, pool, "TESTNET");
        let history = await ingestTransactionPage(transactions, source);
        if (fresh && !history.completeAtAnchor && history.receipt.page_record_count < 100 && canContinue?.()) {
          history = await ingestTransactionPage(transactions, source);
        }
        if (!history.completeAtAnchor) return progress("history_pending");
        check(sameAnchor(income.anchor, history.anchor));
        if (attempt !== null || attemptedHash !== undefined) {
          // Without covered inclusion, or without a shared journal owner for a
          // historical split-store attempt, there is no outcome write authority.
          const covered = await readTransactionHistory(journal, namespace, actor, pool);
          check(covered.state.checkpoint && sameAnchor(covered.state.checkpoint, history.anchor));
          if (!covered.records.some(record => record.transactionHash === attemptedHash) || attempt === null) return progress("attempt_pending");
        } else {
          await recordOperatingCredit(new OperatingCreditDatabase(journal, namespace, actor), operatingCreditOperationId, teamFunders, source);
          const saved = await discovery.loadState();
          check(saved.coverage_complete && saved.checkpoint && sameAnchor(saved.checkpoint, history.anchor) && saved.checkpoint.cursor === income.anchor.cursor);
          const checkpoint = { ...saved.checkpoint };
          const { anchor, sequence, baseFee, pool: accountPool, networkPassphrase } =
            await source.readAccountAtCheckpoint({ pool, firstLedger, checkpoint: { ...checkpoint } });
          check(accountPool === pool && networkPassphrase === Networks.TESTNET && anchor.sequence === checkpoint.through_ledger &&
            anchor.hash === checkpoint.ledger_hash && anchor.closedAt === checkpoint.closed_at);
          const coordinated = await createIssuanceCoordinator({ pool, database: new CustodyDatabase(journal), now, fee: () => baseFee,
            observeAccount: async requested => {
              check(requested === pool); return { network: "TESTNET", pool, sequence };
            },
          })(request_id, actor);
          const currentCommitment = await new IssuanceFeeCommitmentDatabase(journal, { pool, futureRefundFee: () => "300" }).record(request_id, actor);
          try {
            if (AUTOMATIC_FINANCIAL_CUTOVER) {
              const identity = { revision: 1, namespace, pool, network: "TESTNET", request_id };
              const { reservation, unsignedXdr } = coordinated;
              const prepared = reservation.intent.preparation_input;
              const unsignedTx = TransactionBuilder.fromXDR(unsignedXdr, Networks.TESTNET);
              check(unsignedTx instanceof Transaction && unsignedTx.signatures.length === 0 && unsignedTx.source === pool);
              const transactionHash = unsignedTx.hash().toString("hex");
              const expectedUnsigned = { ...identity, kind: "d1_unsigned_transaction_lookup", reservation,
                transaction: { ...identity, kind: "d1_unsigned_transaction_journal", reservation, unsigned_xdr: unsignedXdr,
                  deadline: request.deadline, transaction_sequence: reservation.transaction_sequence, transaction_hash: transactionHash } };
              const unsignedReply = await journal.rpc("d1_load_unsigned_transaction", args);
              check(field(unsignedReply, "error") === null && sameData(expectedUnsigned, field(unsignedReply, "data")));

              const feeReply = await journal.rpc("d1_load_issuance_fee_commitments", args);
              const feeLookup = field(feeReply, "data"), inventory = field(feeLookup, "commitments");
              check(field(feeReply, "error") === null && Array.isArray(inventory));
              const commitmentCount = Object.getOwnPropertyDescriptor(inventory, "length")?.value;
              check(typeof commitmentCount === "number" && commitmentCount > 0 && commitmentCount <= 1001);
              const commitments = Array.from({ length: commitmentCount }, (_, index) => {
                const row = Object.getOwnPropertyDescriptor(inventory, String(index))?.value;
                check(object(row));
                return row;
              });
              check(sameData({ ...identity, kind: "d1_issuance_fee_commitment_lookup", reservation,
                  commitment: currentCommitment, commitments }, feeLookup) &&
                field(currentCommitment, "authorized_by") === actor &&
                sameData(reservation, field(currentCommitment, "reservation")) &&
                field(currentCommitment, "issuance_fee_stroops") === unsignedTx.fee);
              // Drain both independent reads before propagating failures (including scope denial).
              const [historyRead, creditRead] = await Promise.allSettled([
                readTransactionHistory(journal, namespace, actor, pool),
                readOperatingCredits(journal, namespace, actor, pool),
              ]);
              if (historyRead.status === "rejected") throw historyRead.reason;
              if (creditRead.status === "rejected") throw creditRead.reason;
              const covered = historyRead.value, credits = creditRead.value;
              const historyCheckpoint = covered.state.checkpoint;
              check(historyCheckpoint && sameAnchor(historyCheckpoint, checkpoint));
              check(sameData(covered.state.income_state, credits.state.discovery_state));
              const loadEvidence = createAutomaticSuccessorEvidence({ ...scope, request_id }, journal);
              const evidence = await loadEvidence().catch(error => {
                if (error instanceof CustodyError && error.status === 403) throw error;
                throw unavailable();
              });
              check(sameData(anchor, evidence.anchor) && sameData({ first_ledger: firstLedger, cursor: historyCheckpoint.cursor,
                page_count: covered.state.page_count, record_count: covered.state.record_count }, evidence.history));
              const creation = await observePoolCreation(journal, namespace, actor, pool);
              check(creation.firstLedger === firstLedger && sameData(anchor, creation.anchor));
              const account = await source.readAccountAtCheckpoint({ pool, firstLedger, checkpoint: { ...checkpoint } });
              const lastModified = field(account, "lastModifiedLedger");
              check(field(account, "pool") === pool && field(account, "networkPassphrase") === Networks.TESTNET &&
                sameData(anchor, field(account, "anchor")) && field(account, "sequence") === reservation.observed_account_sequence &&
                field(account, "baseFee") === baseFee && typeof lastModified === "number" && Number.isSafeInteger(lastModified) &&
                lastModified >= creation.creation.ledger && lastModified <= anchor.sequence);

              const obligations = calculateOriginalObligations({ namespace, pool, firstLedger, anchor,
                transactions: covered.records, operatingCredits: credits.receipts });
              check(obligations.observedOperatingCreditStroops === credits.observedCreditStroops);
              const donations = new Map(obligations.donations.map(donation => [donation.operationId, donation]));
              const records = new Map(covered.records.map(record => [record.transactionHash, record]));
              const selected = donations.get(payment.operation_id), selectedAmount = decimalAmount(request.amount);
              check(selected && selected.transactionHash === payment.transaction_hash && selected.donor === payment.donor &&
                sameData(selected.asset, payment.asset) && BigInt(selected.amountStroops) === decimalAmount(payment.amount) &&
                selected.confirmedAt === prepared.confirmed_at && records.get(selected.transactionHash)?.ledger === prepared.ledger &&
                selectedAmount <= BigInt(selected.amountStroops));
              const remaining = new Map(obligations.donations.map(donation => [donation.operationId, BigInt(donation.amountStroops)]));
              remaining.set(selected.operationId, BigInt(selected.amountStroops) - selectedAmount);
              const currentRows = commitments.filter(row => field(row, "request_id") === request_id);
              check(currentRows.length === 1 && sameData(currentCommitment, currentRows[0]) &&
                commitments.length === evidence.entries.length + 1);
              let previousCommitment = "";
              for (const commitment of commitments) {
                const id = field(commitment, "request_id");
                check(typeof id === "string" && id > previousCommitment);
                previousCommitment = id;
              }
              const priorTransactions = new Set<string>();
              for (const prior of evidence.entries) {
                const payment = donations.get(prior.payment.operation_id), record = records.get(prior.issuance.transaction_hash);
                check(payment && payment !== selected && remaining.get(payment.operationId) === BigInt(payment.amountStroops) &&
                  payment.transactionHash === prior.payment.transaction_hash && payment.amountStroops === prior.allocation.amount_stroops &&
                  sameData(payment.asset, prior.allocation.asset) && record && record.ledger === prior.inclusion.sequence &&
                  record.ledgerHash === prior.inclusion.hash && record.closedAt === prior.inclusion.closedAt &&
                  record.sequence === prior.issuance.sequence &&
                  hash(Buffer.from(record.envelopeXdr, "base64")).toString("hex") === prior.issuance.envelope_hash);
                const included = parseInitialIssuanceOutcome(pool, record.envelopeXdr, { context: record.context, ...record.raw });
                check(included.outcome === "success" && included.claimableBalanceId === prior.issuance.claimable_balance_id);
                const fee = commitments.find(row => field(row, "request_id") === prior.request_id);
                const priorReservation = field(fee, "reservation"), priorIntent = field(priorReservation, "intent");
                const input = field(priorIntent, "preparation_input"), allocation = field(input, "request");
                const priorPayment = field(input, "payment"), observedSequence = field(priorReservation, "observed_account_sequence");
                const deadline = field(allocation, "deadline"), tx = TransactionBuilder.fromXDR(record.envelopeXdr, Networks.TESTNET);
                const { donor } = payment, amount = field(allocation, "amount"), paymentLedger = records.get(payment.transactionHash)?.ledger;
                const incidentId = field(allocation, "incident_id"), memoHash = field(input, "memo_hash");
                check(fee && field(fee, "namespace") === namespace && field(fee, "pool") === pool &&
                  field(fee, "authorized_by") === prior.actor && field(fee, "future_refund_fee_stroops") === prior.future_refund_fee_stroops &&
                  field(fee, "deadline") === deadline && field(fee, "issuance_fee_stroops") === record.feeBidStroops &&
                  field(priorReservation, "request_id") === prior.request_id && field(priorReservation, "transaction_sequence") === record.sequence &&
                  field(priorReservation, "pool") === pool && field(priorReservation, "namespace") === namespace &&
                  field(priorReservation, "network") === "TESTNET" && typeof observedSequence === "string" && tx instanceof Transaction &&
                  field(input, "request_id") === prior.request_id && field(input, "authorized_by") === prior.actor &&
                  field(input, "confirmed_at") === payment.confirmedAt && paymentLedger !== undefined &&
                  field(input, "ledger") === paymentLedger && typeof incidentId === "string" && typeof memoHash === "string" &&
                  field(priorPayment, "operation_id") === payment.operationId && field(priorPayment, "transaction_hash") === payment.transactionHash &&
                  field(priorPayment, "pool") === pool && field(priorPayment, "donor") === payment.donor && sameData(payment.asset, field(priorPayment, "asset")) &&
                  decimalAmount(field(priorPayment, "amount")) === BigInt(payment.amountStroops) &&
                  typeof deadline === "string" && Date.parse(deadline) / 1000 === prior.allocation.deadline &&
                  field(allocation, "version") === 1 && field(allocation, "donor") === payment.donor &&
                  field(allocation, "beneficiary") === prior.allocation.beneficiary && sameData(payment.asset, field(allocation, "asset")) &&
                  typeof amount === "string" && decimalAmount(amount) === BigInt(payment.amountStroops));
                tx.signatures.splice(0);
                // Reconstruct the prior operation from the checked journal facts, never from the hash alone.
                validateUnsignedTransaction({ pool, networkPassphrase: Networks.TESTNET, observedSequence,
                  transactionSequence: record.sequence, unsignedXdr: tx.toXDR(), expectedTransactionHash: record.transactionHash,
                  prepared: { request_id: prior.request_id, authorized_by: prior.actor, confirmed_at: payment.confirmedAt,
                    ledger: paymentLedger, memo_hash: memoHash, payment: { transaction_hash: payment.transactionHash,
                      operation_id: payment.operationId, pool, donor, asset: payment.asset, amount },
                    request: { version: 1, incident_id: incidentId, donor, asset: payment.asset,
                      amount, beneficiary: prior.allocation.beneficiary, deadline } } });
                priorTransactions.add(record.transactionHash);
                remaining.set(payment.operationId, 0n);
              }
              check(obligations.unexplainedActivity.every(a => a.operationIndex === 0 && priorTransactions.has(a.transactionHash)) &&
                covered.records.every(r => r.outcome !== "failed" || (r.source !== pool && r.feePayer !== pool && !r.poolOperationSourceIndices.length)));
              const grossPrincipal: GrossPrincipalRow[] = [{ asset: { type: "native" }, stroops: obligations.nativeDonorLiabilityStroops }];
              const issued = new Map(obligations.issuedDonorLiabilities.map(({ code, issuer, amountStroops }) => [`${code}:${issuer}`, amountStroops]));
              const balances = field(account, "issuedBalances");
              const balanceCount = Array.isArray(balances) && Object.getOwnPropertyDescriptor(balances, "length")?.value;
              check(typeof balanceCount === "number" && balanceCount <= 1000);
              for (let i = 0; i < balanceCount; i++) {
                const balance = Object.getOwnPropertyDescriptor(balances, String(i))?.value;
                const code = field(balance, "code"), issuer = field(balance, "issuer");
                check(typeof code === "string" && typeof issuer === "string");
                const key = `${code}:${issuer}`;
                grossPrincipal.push({ asset: { type: "issued", code, issuer }, stroops: issued.get(key) ?? "0" });
                issued.delete(key);
              }
              check(issued.size === 0);
              const unissuedRefundOperationIds = [...remaining].filter(([, amount]) => amount > 0n).map(([id]) => id)
                .sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
              const observedAt = now(), expiresAt = Math.min(observedAt + freshness.maximumAgeSeconds,
                anchor.closedAt + freshness.maximumAgeSeconds, Date.parse(request.deadline) / 1000);
              check(Number.isSafeInteger(observedAt) && observedAt + freshness.futureToleranceSeconds >= anchor.closedAt && observedAt < expiresAt);
              // 072/073 are standalone, not dispatcher operations. Only the
              // authorization boundary can distinguish an ambiguous claim from
              // a denial or a failure before the claim was invoked.
              const submission = await submitAuthorizedAutomaticIssuance(transport, automaticScope, {
                preparation: { ...prepared }, unsigned: { transactionHash, reservation }, feeCommitments: commitments,
                historyState: { ...covered.state }, creditState: { ...credits.state }, evidence, creation: { ...creation },
                account, grossPrincipal, unissuedRefundOperationIds, approvedOperatingCreditStroops: credits.observedCreditStroops,
                confirmedPoolFeesSpentStroops: covered.confirmedPoolFeesSpentStroops, observedAt, expiresAt,
              }, async validUntil => {
                const signingWindowOpen = () => {
                  const current = now();
                  check(Number.isSafeInteger(current) && current >= observedAt && current < validUntil);
                };
                signingWindowOpen();
                const poolSigner = await loadPoolSigner(pool);
                signingWindowOpen();
                check(poolSigner instanceof Keypair && poolSigner.publicKey() === pool);
                unsignedTx.sign(poolSigner);
                return unsignedTx.toXDR();
              }, now, fetcher);
              // ACK is unverified transport only; saved attempts never authorize another POST.
              if (submission.invoked) {
                return progress(submission.value.kind === "acknowledged" ? "submission_acknowledged" : "submission_unknown");
              }
              return progress(submission.submission.disposition === AUTOMATIC_SUBMISSION_DISPOSITION.UNKNOWN ? "submission_unknown" : "attempt_pending");
            }
            const submission = await submitInitialIssuance(journal, configuration, fetcher);
            return progress(submission.invoked ? "submission_acknowledged" : "attempt_pending");
          } catch (error) {
            if (claimStarted && !denied) return progress("submission_unknown");
            throw error;
          }
        }
      }
      const { observed_outcome: included } = await recordInitialIssuanceOutcome({ async rpc(name, parameters) {
        if (outcome !== null) check(historicalReads.has(name) || name === "d1_load_issuance_outcome");
        return await journal.rpc(name, parameters);
      } }, bound);
      if (included.outcome === "failed") return progress("issuance_failed");
      // The SDK checked the saved envelope against the admission-matched preparation.
      // Historical inclusion is separate from a fresh, exact CB resource observation.
      try {
        const availability = await horizon.readClaimableBalance({ pool, claimableBalanceId: included.claimableBalanceId,
          beneficiary: request.beneficiary, asset: request.asset, amount: request.amount, deadline: request.deadline,
          minimumLedger: included.observation.ledger, now, ...freshness });
        if (availability.state === "present" && availability.verification === "current_indexer_observation") return progress("cb_observed");
      } catch { /* Missing, stale, or unavailable is not a negative disposition. */ }
      return progress("included_unobserved");
    } catch (error) {
      if (denied) throw new CustodyError("unauthorized_issuance_service_scope", 403);
      throw error instanceof CustodyError && error.code !== "unauthorized_admin_wallet" ? error : unavailable();
    }
  };
}
