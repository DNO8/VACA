import { StrKey } from "@stellar/stellar-sdk";
import { CustodyError } from "./handler.ts";
import { CustodyDatabase } from "./adapters.ts";
import { readAutomaticSignedTransaction } from "./automatic-signed-transaction-journal.ts";
import { readAutomaticFinancialObservation } from "./automatic-financial-observation-reader.ts";

type Client = ConstructorParameters<typeof CustodyDatabase>[0];
type DTO = Record<string, unknown>;
export interface AutomaticSubmissionEvidenceScope {
  readonly namespace: string;
  readonly pool: string;
  readonly actor: string;
  readonly requestId: string;
  readonly snapshotHash: string;
}
export interface AutomaticSubmissionEvidence {
  readonly signed: Readonly<DTO>;
  readonly observation: Readonly<DTO>;
}
const unavailable = () => new CustodyError("automatic_submission_evidence_unavailable", 503);
function check(value: unknown): asserts value { if (!value) throw unavailable(); }
function object(value: unknown): value is DTO {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

/** The cross-envelope join the single readers cannot make: the signed receipt
 * and its observation must agree on request/transaction/snapshot identity.
 * Historical evidence only: never freshness, signing or claim authority. */
export async function joinAutomaticSubmissionEvidence(
  client: Client, scope: AutomaticSubmissionEvidenceScope
): Promise<Readonly<AutomaticSubmissionEvidence>> {
  try {
    check(typeof scope.namespace === "string" && uuid.test(scope.namespace));
    check(typeof scope.requestId === "string" && uuid.test(scope.requestId));
    check(typeof scope.snapshotHash === "string" && digest.test(scope.snapshotHash));
    check(typeof scope.pool === "string" && /^G[A-Z2-7]{55}$/.test(scope.pool) && StrKey.isValidEd25519PublicKey(scope.pool));
    check(typeof scope.actor === "string" && /^G[A-Z2-7]{55}$/.test(scope.actor) && StrKey.isValidEd25519PublicKey(scope.actor));
    const signedLookup = await readAutomaticSignedTransaction(client,
      { namespace: scope.namespace, pool: scope.pool, actor: scope.actor, requestId: scope.requestId });
    check(signedLookup.transaction !== null); // No join without a signed receipt.
    const signed = signedLookup.transaction;
    const observationLookup = await readAutomaticFinancialObservation(client,
      { namespace: scope.namespace, pool: scope.pool, actor: scope.actor,
        requestId: scope.requestId, snapshotHash: scope.snapshotHash });
    const observation = observationLookup.observation;
    // Cross-envelope coherence: the join the single readers cannot enforce.
    check(signed.request_id === observation.request_id &&
      signed.namespace === observation.namespace &&
      signed.network === observation.network &&
      signed.pool === observation.pool &&
      signed.transaction_hash === observation.transaction_hash &&
      signed.snapshot_hash === observation.snapshot_hash &&
      signed.snapshot_hash === scope.snapshotHash &&
      signed.authorized_by === observation.authorized_by);
    const snapshot = observation.snapshot;
    check(object(snapshot) && snapshot.requestId === scope.requestId &&
      snapshot.namespace === scope.namespace && snapshot.pool === scope.pool &&
      snapshot.actor === observation.authorized_by);
    return Object.freeze({ signed, observation });
  } catch {
    throw unavailable();
  }
}
