/** Private diagnostic vocabulary, never HTTP input/output or financial authority. */
export const REMAINDER_REJECTION_STAGE = {
  SIGNER_SETUP: "signer.setup", SIGNER_JOURNAL: "signer.journal", SIGNER_FINANCIAL: "signer.financial",
  SIGNER_CLAIM: "signer.claim", SIGNER_SIGN: "signer.sign",
  SIGNER_POST_SAVE_ACK: "signer.post-save-ack", SIGNER_POST_SAVE_READBACK: "signer.post-save-readback",
  AUTHORIZATION_SETUP: "authorization.setup", AUTHORIZATION_LOOKUP: "authorization.lookup",
  AUTHORIZATION_SIGNER: "authorization.signer", AUTHORIZATION_FINANCIAL: "authorization.financial",
  AUTHORIZATION_BEFORE_CLAIM: "authorization.before-claim", AUTHORIZATION_AFTER_CLAIM: "authorization.after-claim",
  AUTHORIZATION_READBACK: "authorization.readback", AUTHORIZATION_BEFORE_SEND: "authorization.before-send",
} as const;
export type RemainderRejectionStage = typeof REMAINDER_REJECTION_STAGE[keyof typeof REMAINDER_REJECTION_STAGE];
export const REMAINDER_REJECTION_REASON = {
  UNAVAILABLE: "binding_or_dependency_unavailable", ACK: "acknowledgement_mismatch", READBACK: "readback_mismatch",
  BEFORE_DEADLINE: "before_deadline", TRANSACTION_EXPIRED: "transaction_expired", FINANCIAL_FUTURE: "financial_not_yet_valid",
  FINANCIAL_EXPIRED: "financial_expired", FUNDING_FUTURE: "funding_not_yet_valid", FUNDING_AGE: "funding_too_old",
  FUNDING_EXPIRED: "funding_expired", EXPIRY_MISMATCH: "expiry_mismatch", SOURCE_SEQUENCE: "source_sequence_mismatch",
  TRANSACTION_SEQUENCE: "transaction_sequence_mismatch", TIMEBOUNDS: "transaction_timebounds_mismatch",
  CHECKPOINT_EXPIRY: "checkpoint_expiry_mismatch", CHECKPOINT_AGE: "checkpoint_stale", CHECKPOINT_FUTURE: "checkpoint_in_future",
} as const;
export type RemainderRejectionReason = typeof REMAINDER_REJECTION_REASON[keyof typeof REMAINDER_REJECTION_REASON];
export interface RemainderRejection {
  readonly stage: RemainderRejectionStage;
  readonly reason: RemainderRejectionReason;
  readonly now?: number;
  readonly expiresAt?: number | null;
  readonly observedAt?: number;
  readonly deadline?: number;
  readonly validUntil?: number;
  readonly fundingStartedAt?: number;
  readonly fundingObservedAt?: number;
  readonly fundingExpiresAt?: number | null;
  readonly maximumAgeSeconds?: number | null;
  readonly futureToleranceSeconds?: number;
  readonly checkpointClosedAt?: number;
}
/** Trusted host-owned synchronous observer. Return values never authorize anything. */
export type RemainderRejectionObserver = (event: Readonly<RemainderRejection>) => void;
/** Nesting this wrapper preserves the owning first rejection through outer catches. */
export function firstRemainderRejection(observer?: RemainderRejectionObserver): RemainderRejectionObserver {
  let reported = false;
  return event => {
    if (reported) return;
    reported = true;
    try {
      const result: unknown = observer?.(Object.freeze({ ...event }));
      // Do not await an accidentally async observer or leave its rejection unhandled.
      if (result !== undefined) void Promise.resolve(result).catch(() => {});
    } catch { /* Diagnostics cannot replace the business failure. */ }
  };
}
