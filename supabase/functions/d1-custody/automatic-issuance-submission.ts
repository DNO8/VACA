import { hash, Keypair, Networks, StrKey, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import { CustodyError, type Preparation } from "./handler.ts";
import type { CustodyDatabase } from "./adapters.ts";
import { assembleAndRecordAutomaticSigningSnapshot, assembleAndRecordAutomaticSnapshot,
  type AutomaticSigningAssemblyInputs } from "./automatic-financial-assembly.ts";
import { readAutomaticFinancialObservation } from "./automatic-financial-observation-reader.ts";
import type { InitialSubmissionArtifact } from "./initial-submission-authorization.ts";
import { validateUnsignedTransaction } from "./unsigned-transaction.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type DTO = Record<string, unknown>;
export interface AutomaticSubmissionScope {
  readonly namespace: string;
  readonly pool: string;
  readonly actor: string;
  readonly requestId: string;
}
export interface AutomaticSubmissionInputs {
  /** Canonical reader outputs and trusted host facts for the T35 assembly. */
  readonly assembly: Parameters<typeof assembleAndRecordAutomaticSnapshot>[2];
  readonly signedXdr: string;
  readonly attemptId: string;
}
interface SubmissionEvidence {
  readonly kind: "d1_automatic_submission_response";
  readonly revision: 1;
  readonly verification: "unverified";
  readonly transactionHash: string;
  readonly snapshotHash: string;
}
export const AUTOMATIC_SUBMISSION_DISPOSITION = {
  NEW: "new_winner", HISTORICAL: "historical_winner", UNKNOWN: "unknown",
} as const;
interface NewWinner extends SubmissionEvidence {
  readonly disposition: typeof AUTOMATIC_SUBMISSION_DISPOSITION.NEW;
  readonly claimed: true;
  readonly attemptId: string;
}
interface HistoricalWinner extends SubmissionEvidence {
  readonly disposition: typeof AUTOMATIC_SUBMISSION_DISPOSITION.HISTORICAL;
  readonly claimed: false;
  readonly attemptId: string;
}
interface UnknownWinner extends SubmissionEvidence {
  readonly disposition: typeof AUTOMATIC_SUBMISSION_DISPOSITION.UNKNOWN;
  readonly claimed: null;
  readonly attemptId: null;
}
/** Durable claim evidence only — even `claimed: true` is not permission to send. */
export type AutomaticSubmissionResponse = NewWinner | HistoricalWinner | UnknownWinner;
type HistoricalResult = Readonly<{ submission: HistoricalWinner; attempt: Readonly<Attempt> }>;
type AuthorizationResult<T> = Readonly<{ invoked: false; submission: HistoricalWinner | UnknownWinner } |
  { invoked: true; submission: NewWinner; value: T }>;
type Rpc = (name: string, parameters: DTO) => Promise<DTO>;
interface SignedReceipt extends DTO {
  authorized_by: string;
  transaction_hash: string;
  snapshot_hash: string;
  envelope_hash: string;
  signed_xdr: string;
  reservation: DTO;
}
interface Attempt extends DTO {
  authorized_by: string;
  snapshot_hash: string;
  attempt_id: string;
  claimed_at: number;
}
interface Window { readonly observedAt: number; readonly expiresAt: number }
const unavailable = () => new CustodyError("automatic_submission_unavailable", 503);
const scopeDenied = (error: unknown): error is CustodyError =>
  error instanceof CustodyError && error.status === 403 && error.code === "unauthorized_issuance_service_scope";
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const xdrShape = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function copy<T>(value: T): T {
  const seen = new Set<object>(); let nodes = 0, characters = 0;
  function visit(v: unknown, depth: number) {
    check(++nodes <= 20000 && depth <= 40);
    if (typeof v === "string") { check((characters += v.length) <= 2097152); return; }
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") { check(Number.isFinite(v)); return; }
    check(typeof v === "object" && v !== null && !seen.has(v)); seen.add(v as object);
    check(Object.getPrototypeOf(v) === (Array.isArray(v) ? Array.prototype : Object.prototype) || Object.getPrototypeOf(v) === null);
    check(Object.getOwnPropertySymbols(v).length === 0);
    if (Array.isArray(v)) check(v.length <= 20000 && Object.keys(v).length === v.length && Object.keys(v).every((k, i) => k === String(i)));
    const descriptors = Object.getOwnPropertyDescriptors(v);
    check(Object.keys(descriptors).length === Object.keys(v).length + (Array.isArray(v) ? 1 : 0));
    for (const [k, d] of Object.entries(descriptors)) {
      check(!d.get && !d.set);
      if (Array.isArray(v) && k === "length") continue;
      check(d.enumerable && (characters += k.length) <= 2097152);
      visit(d.value, depth + 1);
    }
  }
  visit(value, 0);
  const text = JSON.stringify(value);
  check(new TextEncoder().encode(text).length <= 2097152);
  return JSON.parse(text);
}

function freeze<T>(value: T): T {
  if (object(value) || Array.isArray(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((child, i) => same(child, b[i]));
  return object(a) && object(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b, k) && same(a[k], b[k]));
}
const isHash = (v: unknown): v is string => typeof v === "string" && digest.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && uuid.test(v);
const isWallet = (v: unknown): v is string => typeof v === "string" && /^G[A-Z2-7]{55}$/.test(v) && StrKey.isValidEd25519PublicKey(v);
const seconds = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function bound(scope: AutomaticSubmissionScope, v: unknown, kind: string, fields: number): v is DTO {
  return object(v) && Object.keys(v).length === fields && v.kind === kind && v.revision === 1 &&
    v.request_id === scope.requestId && v.namespace === scope.namespace && v.pool === scope.pool && v.network === "TESTNET";
}
const args = (scope: AutomaticSubmissionScope) => ({ p_request_id: scope.requestId, p_actor: scope.actor });
function boundary(client: Client, scope: AutomaticSubmissionScope) {
  const owner = Object.freeze(copy(scope));
  check(isId(owner.namespace) && isId(owner.requestId) && isWallet(owner.pool) && isWallet(owner.actor));
  const boundClient: Client = { rpc: client.rpc.bind(client) };
  const rpc: Rpc = async (name, parameters) => {
    let reply: unknown;
    // A rejection (even a typed 403) or a failed copy is not a decoded SQL denial.
    try { reply = copy(await boundClient.rpc(name, parameters)); }
    catch { throw unavailable(); }
    check(object(reply) && Object.hasOwn(reply, "data") && Object.hasOwn(reply, "error"));
    if (reply.data === null && object(reply.error) && reply.error.code === "42501" &&
        reply.error.message === "unauthorized_issuance_service_scope") throw new CustodyError("unauthorized_issuance_service_scope", 403);
    check(reply.error === null && object(reply.data));
    return reply.data;
  };
  return { owner, boundClient, rpc };
}
function evidence(transactionHash: string, snapshotHash: string): SubmissionEvidence {
  return { kind: "d1_automatic_submission_response", revision: 1, verification: "unverified", transactionHash, snapshotHash };
}
function unknown(signed: SignedReceipt): UnknownWinner {
  return Object.freeze({ ...evidence(signed.transaction_hash, signed.snapshot_hash),
    disposition: AUTOMATIC_SUBMISSION_DISPOSITION.UNKNOWN, claimed: null, attemptId: null });
}
function windowOf(snapshot: DTO): Window {
  const { observedAt, expiresAt } = snapshot;
  check(seconds(observedAt) && seconds(expiresAt) && expiresAt > observedAt && expiresAt - observedAt <= 30);
  return { observedAt, expiresAt };
}
function parseEnvelope(pool: string, signedXdr: unknown): Transaction {
  try {
    check(typeof signedXdr === "string" && signedXdr.length > 0 && signedXdr.length <= 65536 && xdrShape.test(signedXdr));
    const tx = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
    check(tx instanceof Transaction && tx.toEnvelope().switch().name === "envelopeTypeTx" && tx.source === pool &&
      tx.toXDR() === signedXdr && tx.signatures.length === 1);
    const verifier = Keypair.fromPublicKey(pool), signature = tx.signatures[0];
    check(signature.hint().equals(verifier.signatureHint()) && verifier.verify(tx.hash(), signature.signature()));
    return tx;
  } catch {
    throw unavailable();
  }
}
function validateEnvelope(scope: AutomaticSubmissionScope, tx: Transaction, transactionHash: string, reservation: unknown) {
  check(bound(scope, reservation, "d1_issuance_sequence_reservation", 9));
  const { observed_account_sequence, transaction_sequence, intent } = reservation;
  check(bound(scope, intent, "d1_issuance_request_intent", 8) && typeof observed_account_sequence === "string" &&
    typeof transaction_sequence === "string" && object(intent.preparation_input) && object(intent.preparation));
  const prepared = intent.preparation_input, allocation = intent.preparation.allocation;
  check(Object.keys(prepared).length === 7 && prepared.request_id === scope.requestId && isWallet(prepared.authorized_by) &&
    isHash(prepared.memo_hash) && seconds(prepared.ledger) && object(prepared.payment) &&
    isHash(prepared.payment.transaction_hash) && typeof prepared.payment.operation_id === "string" &&
    /^[1-9][0-9]{0,19}$/.test(prepared.payment.operation_id) && object(prepared.request) &&
    Object.keys(intent.preparation).length === 4 && intent.preparation.revision === 1 &&
    intent.preparation.state === "allocated" && intent.preparation.request_id === scope.requestId &&
    object(allocation) && Object.keys(allocation).length === 5 && allocation.state === "allocated" &&
    typeof allocation.allocated_at === "string" && Number.isFinite(Date.parse(allocation.allocated_at)) &&
    allocation.allocated_amount === prepared.request.amount && object(allocation.reservation) &&
    Object.keys(allocation.reservation).length === 5 && allocation.reservation.state === "reserved" &&
    allocation.reservation.request_id === scope.requestId && allocation.reservation.authorized_by === prepared.authorized_by &&
    typeof allocation.reservation.reserved_at === "string" && Number.isFinite(Date.parse(allocation.reservation.reserved_at)) &&
    same(allocation.payment, prepared.payment) && same(allocation.reservation.request, prepared.request));
  const min = Number(tx.timeBounds?.minTime), max = Number(tx.timeBounds?.maxTime);
  // Use the same canonical historical reconstruction as the unsigned journal.
  tx.signatures.splice(0);
  try {
    validateUnsignedTransaction({ pool: scope.pool, networkPassphrase: Networks.TESTNET, observedSequence: observed_account_sequence,
      transactionSequence: transaction_sequence, unsignedXdr: tx.toXDR(), expectedTransactionHash: transactionHash,
      prepared: prepared as unknown as Preparation });
  } catch {
    throw unavailable();
  }
  return { min, max };
}
function signedReceipt(scope: AutomaticSubmissionScope, value: unknown): SignedReceipt {
  check(bound(scope, value, "d1_automatic_signed_transaction_journal", 12) && isWallet(value.authorized_by) &&
    isHash(value.transaction_hash) && isHash(value.snapshot_hash) && isHash(value.envelope_hash) &&
    typeof value.signed_xdr === "string" && value.signed_xdr.length > 0 && value.signed_xdr.length <= 65536 &&
    xdrShape.test(value.signed_xdr) && object(value.reservation));
  check(hash(Buffer.from(value.signed_xdr, "base64")).toString("hex") === value.envelope_hash);
  return value as SignedReceipt;
}
function attemptReceipt(scope: AutomaticSubmissionScope, value: unknown, signed: SignedReceipt): Attempt {
  check(bound(scope, value, "d1_automatic_submission_attempt", 13) && isWallet(value.authorized_by) &&
    isId(value.attempt_id) && isHash(value.snapshot_hash) && seconds(value.claimed_at) &&
    value.transaction_hash === signed.transaction_hash && value.envelope_hash === signed.envelope_hash &&
    same(value.reservation, signed.reservation));
  return value as Attempt;
}
async function observationWindow(rpc: Rpc, scope: AutomaticSubmissionScope, signed: SignedReceipt, snapshotHash: string, actor: string) {
  let denial: CustodyError | undefined;
  try {
    const lookup = await readAutomaticFinancialObservation({ async rpc(name, parameters) {
      try { return { data: await rpc(name, parameters), error: null }; }
      catch (error) { if (scopeDenied(error)) denial = error; throw error; }
    } }, { ...scope, snapshotHash });
    const { snapshot, authorized_by } = lookup.observation;
    check(lookup.transaction_hash === signed.transaction_hash && authorized_by === actor &&
      object(snapshot) && object(snapshot.unsigned) && Object.keys(snapshot.unsigned).length === 2 &&
      snapshot.unsigned.transactionHash === signed.transaction_hash && same(snapshot.unsigned.reservation, signed.reservation) &&
      object(signed.reservation.intent) && same(snapshot.preparation, signed.reservation.intent.preparation_input));
    return windowOf(snapshot);
  } catch {
    if (denial !== undefined) throw denial;
    throw unavailable();
  }
}
function checkClaimTime(attempt: Attempt, window: Window, envelope: { min: number; max: number }) {
  const t = attempt.claimed_at;
  // A persisted claim can precede the envelope's minTime (e.g. SQL/host skew).
  // That is historical evidence only; the live action requires minTime below.
  check(t + 2 >= window.observedAt && t < window.expiresAt && t <= envelope.max);
}
async function historical(rpc: Rpc, scope: AutomaticSubmissionScope, value: unknown, signed: SignedReceipt,
  envelope: ReturnType<typeof validateEnvelope>, a: Window): Promise<HistoricalResult> {
  const attempt = attemptReceipt(scope, value, signed);
  // A is immutable signing provenance; B is the winner's independent financial observation.
  const sameObservation = attempt.snapshot_hash === signed.snapshot_hash;
  if (sameObservation) check(attempt.authorized_by === signed.authorized_by);
  const b = sameObservation ? a : await observationWindow(rpc, scope, signed, attempt.snapshot_hash, attempt.authorized_by);
  checkClaimTime(attempt, b, envelope);
  const submission: HistoricalWinner = Object.freeze({ ...evidence(signed.transaction_hash, attempt.snapshot_hash),
    disposition: AUTOMATIC_SUBMISSION_DISPOSITION.HISTORICAL, claimed: false, attemptId: attempt.attempt_id });
  return Object.freeze({ submission, attempt: freeze(attempt) });
}
async function readHistory(rpc: Rpc, scope: AutomaticSubmissionScope) {
  const winner = await rpc("d1_load_automatic_submission_attempt", args(scope));
  check(bound(scope, winner, "d1_automatic_submission_attempt_lookup", 7) && (winner.attempt === null || object(winner.attempt)));
  const saved = await rpc("d1_load_automatic_signed_transaction", args(scope));
  check(bound(scope, saved, "d1_automatic_signed_transaction_lookup", 7));
  if (saved.transaction === null) { check(winner.attempt === null); return null; }
  const signed = signedReceipt(scope, saved.transaction);
  const envelope = validateEnvelope(scope, parseEnvelope(scope.pool, signed.signed_xdr), signed.transaction_hash, signed.reservation);
  const a = await observationWindow(rpc, scope, signed, signed.snapshot_hash, signed.authorized_by);
  // An orphan signed row is not authority to sign again or recover an ambiguous claim.
  return winner.attempt === null ? Object.freeze({ submission: unknown(signed), attempt: null }) :
    await historical(rpc, scope, winner.attempt, signed, envelope, a);
}
/** Scoped lookup only. Neither lookup nor a persisted attempt can open an action. */
export async function readAutomaticSubmissionHistory(client: Client, scope: AutomaticSubmissionScope) {
  const { rpc, owner } = boundary(client, scope);
  return await readHistory(rpc, owner);
}

/** Compatibility composition for pre-signed input. Never grants a transport action. */
export async function submitAutomaticIssuance(
  client: Client, scope: AutomaticSubmissionScope, inputs: AutomaticSubmissionInputs,
): Promise<AutomaticSubmissionResponse> {
  try {
    const { owner, boundClient, rpc } = boundary(client, scope);
    const { signedXdr, attemptId } = inputs;
    check(isId(attemptId));
    const tx = parseEnvelope(owner.pool, signedXdr);
    const saved = await readHistory(rpc, owner);
    if (saved !== null) return saved.submission;
    const assembled = await assembleAndRecordAutomaticSnapshot(boundClient, owner, inputs.assembly);
    return (await recordSignedAndClaim(rpc, owner, signedXdr, tx, attemptId, assembled)).submission;
  } catch (error) {
    if (scopeDenied(error)) throw error;
    throw unavailable();
  }
}

/** Internal host composition. The action must be supplied before any reads; a
 * serialized disposition cannot invoke it. No transport is implemented here. */
export async function withAutomaticSubmissionAuthorization<T>(
  client: Client, scope: AutomaticSubmissionScope, assembly: AutomaticSigningAssemblyInputs,
  sign: (expiresAt: number) => Promise<string>, now: () => number,
  action: (artifact: InitialSubmissionArtifact) => T | Promise<T>,
): Promise<AuthorizationResult<T>> {
  const { owner, boundClient, rpc } = boundary(client, scope);
  check(typeof sign === "function" && typeof now === "function" && typeof action === "function");
  const saved = await readHistory(rpc, owner);
  if (saved !== null) return Object.freeze({ invoked: false, submission: saved.submission });
  const assembled = await assembleAndRecordAutomaticSigningSnapshot(boundClient, owner, assembly);
  const window = windowOf(assembled.snapshot);
  let last = window.observedAt;
  const clock = () => { const n = now(); check(seconds(n) && n >= last); last = n; return n; };
  check(clock() < window.expiresAt);
  // A fully bound, durable fresh receipt is required before the private signer.
  const signedXdr = await sign(window.expiresAt);
  check(clock() < window.expiresAt);
  const tx = parseEnvelope(owner.pool, signedXdr);
  const { submission, grant } = await recordSignedAndClaim(rpc, owner, signedXdr, tx, crypto.randomUUID(), assembled, clock);
  if (submission.disposition !== AUTOMATIC_SUBMISSION_DISPOSITION.NEW) return Object.freeze({ invoked: false, submission });
  check(grant !== undefined);
  const { artifact, envelope, signed, before } = grant;
  try {
    const current = clock();
    check(current < window.expiresAt && current >= envelope.min && current <= envelope.max &&
      typeof artifact.attempt.claimed_at === "number" && artifact.attempt.claimed_at >= before - 2 && artifact.attempt.claimed_at <= current + 2);
  } catch {
    return Object.freeze({ invoked: false, submission: unknown(signed) });
  }
  const value = await action(artifact); // No await between the final validity check and invocation.
  return Object.freeze({ invoked: true, submission, value });
}

export async function authorizeAndSubmitAutomaticIssuance(
  client: Client, scope: AutomaticSubmissionScope, assembly: AutomaticSigningAssemblyInputs,
  sign: (expiresAt: number) => Promise<string>, now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<AutomaticSubmissionResponse> {
  return (await withAutomaticSubmissionAuthorization(client, scope, assembly, sign, now, () => undefined)).submission;
}

interface LocalGrant {
  readonly artifact: InitialSubmissionArtifact;
  readonly envelope: ReturnType<typeof validateEnvelope>;
  readonly signed: SignedReceipt;
  readonly before: number;
}
async function recordSignedAndClaim(
  rpc: Rpc, scope: AutomaticSubmissionScope, signedXdr: string, tx: Transaction, attemptId: string,
  { snapshot, snapshotHash }: Awaited<ReturnType<typeof assembleAndRecordAutomaticSigningSnapshot>>,
  clock?: () => number,
): Promise<{ submission: AutomaticSubmissionResponse; grant?: LocalGrant }> {
  const a = windowOf(snapshot), unsigned = snapshot.unsigned;
  check(object(unsigned) && isHash(unsigned.transactionHash));
  const envelope = validateEnvelope(scope, tx, unsigned.transactionHash, unsigned.reservation);
  const signed = signedReceipt(scope, await rpc("d1_record_automatic_signed_transaction",
    { ...args(scope), p_snapshot_hash: snapshotHash, p_signed_xdr: signedXdr }));
  check(signed.snapshot_hash === snapshotHash && signed.signed_xdr === signedXdr && signed.authorized_by === scope.actor &&
    signed.transaction_hash === unsigned.transactionHash && same(signed.reservation, unsigned.reservation));
  const before = clock?.() ?? a.observedAt;
  if (clock !== undefined) check(before < a.expiresAt && before >= envelope.min && before <= envelope.max);
  try {
    // From this call on, an invalid or lost reply cannot prove the claim did not commit.
    const claim = await rpc("d1_claim_automatic_submission_attempt", { ...args(scope), p_snapshot_hash: snapshotHash, p_attempt_id: attemptId });
    check(Object.keys(claim).length === 4 && claim.kind === "d1_automatic_submission_claim" &&
      claim.revision === 1 && typeof claim.claimed === "boolean");
    if (!claim.claimed) return await historical(rpc, scope, claim.attempt, signed, envelope, a);
    const attempt = attemptReceipt(scope, claim.attempt, signed);
    check(attempt.attempt_id === attemptId && attempt.authorized_by === scope.actor && attempt.snapshot_hash === snapshotHash);
    checkClaimTime(attempt, a, envelope);
    const submission: NewWinner = Object.freeze({ ...evidence(signed.transaction_hash, snapshotHash),
      disposition: AUTOMATIC_SUBMISSION_DISPOSITION.NEW, claimed: true, attemptId });
    const artifact = freeze({ signedXdr, transactionHash: signed.transaction_hash, attempt });
    return { submission, grant: { artifact, envelope, signed, before } };
  } catch (error) {
    if (scopeDenied(error)) throw error;
    return { submission: unknown(signed) };
  }
}
