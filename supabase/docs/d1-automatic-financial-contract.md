# Automatic financial observations: implementation contract

The automatic processor must persist and validate a fresh financial observation (A) before it loads the pool signing key. This contract keeps automatic observations distinct without changing existing manual/B formats or granting permission to send. It does not establish integrated acceptance or deployment readiness.

## Automatic processor: order before signing

1. **Bind the financial inputs.** After admission and the pending-attempt guard, use complete history and operating-credit receipts, the 070 successor evidence, the pool creation and account observations, and the persisted fee commitments and reservation. Recompute the unsigned Testnet XDR's transaction hash, bind the evidence to the covered history, and derive the budget from the actual account fields. Do not overwrite the observed sequence or last-modified ledger.
2. **Persist and validate A.** The internal `authorizeAndSubmitAutomaticIssuance` path calls standalone `d1_record_fresh_automatic_financial_observation` (072) once. It validates both detached receipt layers against the submitted snapshot, scope, transaction hash, PostgreSQL snapshot hash and expiry, without invoking accessors. A notification cannot supply a receipt or hash as signing authority. Exact scope denial is HTTP 403; malformed authority fails closed. These failures cause no key load, signed journal write, claim, or POST. They do not roll back legitimate prerequisite writes or a committed A whose reply was invalid.
3. **Sign, then use the existing 073 continuation.** The callback checks the local expiry before and after loading the pool key, then signs the checked XDR. The shared continuation records those bytes and requests the one-shot claim; it does not POST. Its acknowledgement is not inclusion, claimable-balance evidence, or permission to resend.

Existing `submitAutomaticIssuance` callers retain the pre-signed input contract: validate scope, attempt ID, and signed XDR before reading or persisting the assembly. This compatibility path still uses the ordinary 072 record call and its existing acknowledgement checks; it does not open the processor's signing callback.

## Delivery boundaries

1. T30: owner-private arithmetic validation only; no storage, freshness, signing or public service authority.
2. T31: dormant scoped persistence/freshness plus legacy-kind fences.
3. T32: private sign/claim compatibility, preserving historical replay and one-shot submission.
4. T33: exact dual-kind historical readers, tested against actual producer JSONB bytes.
5. T34/T35: automatic-only accounting and trusted host authorization/cutover.
6. T26: integrated successive-issuance acceptance. Separate SQL and SDK evidence is not integrated acceptance.

Do not activate automatic writes into the shared store before its consumers and legacy fences are ready. Do not widen the 065 dispatcher or change the legacy 19-key snapshot.

## Snapshot v1

The exact 21 keys of `d1_automatic_financial_snapshot`, revision `1`, are:

```text
kind, revision, namespace, network, pool, requestId, actor,
anchor, observedAt, expiresAt, preparation, unsigned, feeInventory,
historyState, creditState, creation, account, successorEvidence,
principalByAsset, fees, budget
```

`network` is `TESTNET`. Identities use the existing canonical UUID/address rules. Money and account sequences are canonical nonnegative int64 decimal strings; operation IDs are positive uint64 decimal strings. Ledger numbers are positive uint32; epoch values are safe nonnegative integers. Reject extra keys, coercions, duplicate identities and invalid ordering. The complete PostgreSQL JSONB snapshot text is limited to 1 MiB, without truncation.

| Field | Binding |
| --- | --- |
| `anchor` | Exact `{sequence,hash,closedAt}` checkpoint, lowercase hex64 hash. |
| `preparation` | Exact canonical reservation intent's `preparation_input`, automatic provenance, full payment allocation and registered beneficiary; original `confirmed_at + 300` deadline. |
| `unsigned` | Exact `{transactionHash,reservation}` from the canonical unsigned lookup. New authorization requires the active owner and transaction sequence equal to observed account sequence plus one. |
| `feeInventory` | Complete canonical 027 commitments, ordered by request UUID: current request plus exactly one matching commitment per 070 entry. Extra/unclassified commitments fail closed. |
| `historyState`, `creditState`, `creation`, `account` | Existing exact DTOs, not placeholders. Complete financial history and matching credit discovery, creation first ledger, account and evidence anchor. `account` is the current `PoolAccountObservation`; its sequence/last-modified ledger must match the reservation and checkpoint bounds. |
| `successorEvidence` | Exact `{revision,evidenceHash,entryCount}`: revision1, count0–1000; digest commits to the FULL SQL070 result excluding `evidence_hash`. SQL recomputes it under write locks. TS never substitutes its own JSON serialization for the PG digest. |

### Principal and fees

`principalByAsset` contains exact `{asset,grossStroops,dischargedStroops,netStroops}` rows. Gross is PRE-exclusion: validated operating-credit exclusions are bounded canonical amounts validated only at the gross-derivation layer; they are never subtracted from gross there — netting happens exclusively in this calculator via evidence discharges, and `excludedHistorical` stays "0" in budget assembly. Native is first; issued assets follow bytewise `(code,issuer)` order. Include exactly native plus the union of canonical donor assets and account issued balances. Missing balances are not zero. Each `net = gross - discharged >= 0`.

The trusted host derives gross principal from complete canonical XDR history, excluding only validated operating credit. Discharge each prior full allocation once, by asset, joining payment hash/operation ID and exact amount to SQL070 and independently verified issuance XDR. Current principal remains protected until issued. A matching hash alone never explains an operation.

`fees` has exactly these keys:

```text
approvedOperatingCreditStroops, actualPoolFeesStroops,
unissuedRefundOperationIds, unissuedRefundHoldStroops,
priorRefundHolds, priorRefundHoldStroops,
currentIssuanceFeeStroops, currentRefundHoldStroops
```

- Unissued IDs are numerically ordered and distinct. Count each positive remainder after subtracting exact prior full discharges and the selected amount for the current request. The hold is `count * account.baseFee`; this reservation does not discharge current principal.
- `priorRefundHolds` contains exact `{requestId,amountStroops}` rows, ordered by UUID, one per prior entry. Preserve each recorded future-refund commitment; sum without releasing or repricing it.
- Current issuance/refund fees come from the current commitment. Actual charged pool fees are counted once from complete history; do not add historical bids again.
- No hold release follows from retirement, expiry or a missing CB. Unknown/manual/failed/nonretired spending fails closed.

### Budget and validator boundary

`budget` retains the ten exact `OperatingBudget` output keys from `operating-budget.ts`. Reproduce its bounded integer arithmetic: net principal is donor liability; excluded historical amounts are zero; other future fees equal unissued plus prior holds. Preserve sponsorship minimum and two new claimant reserves. Current issuance fee is at least one base fee; current refund hold is at least two. Both team and physical caps must cover required operating funds, and issued balances must cover all issued liabilities.

T30 exposes only owner-private `d1_assert_automatic_financial_arithmetic(principal, account, fees, budget)`. It validates these four normalized inputs and their arithmetic, not the complete snapshot, live identity, provenance, SDK truth or funding authority. T31 must additionally validate the full 21-key body and all live relational bindings. No service/application role receives EXECUTE on the pure helper.

## Receipts and fresh authorization

The new observation kind is `d1_automatic_financial_observation`, revision1, with exact keys `kind,revision,request_id,namespace,network,pool,authorized_by,transaction_hash,snapshot_hash,snapshot`.

The fresh kind is `d1_fresh_automatic_financial_observation`, revision1, with exact keys `kind,revision,request_id,namespace,network,pool,authorized_by,transaction_hash,snapshot_hash,validated_at,expires_at,observation`. Authorizer equals snapshot actor. Snapshot hash is SHA256 of the complete UTF-8 PG JSONB text; validated time is floored DB wall-clock time. Keep real lookup, signed, attempt, outcome and retirement envelopes and FKs.

Use read committed and existing scope → pool → preparation/provenance locks, then canonical readers/owner locks. Every new authorization, including stored-hash reuse, rechecks live state after waits. Sample DB time after the last blocking read and again after any blocking insert: `observedAt + 2 >= anchor.closedAt`, `observedAt <= now + 2`, `observedAt < expiresAt <= min(anchor.closedAt + 30, deadline)`, and `now < expiresAt` and `< deadline`. Historical lookup grants no freshness.

Before shared-store activation, explicitly fence legacy fresh validation to the legacy observation AND snapshot kinds/revisions. Fence first legacy claim against automatic signed A; automatic claim requires automatic signed A and automatic fresh B for the same unsigned transaction/owner. Preserve existing `claimed:false` acknowledgement ordering and old legacy automatic rows. Never mint a send permission from an ambiguous claim.

## Historical compatibility and acceptance limits

Source-pin forward changes to the exact functions/ACLs they replace. Preserve SQL042 membership and SQL055/057/058 reader contracts. Extend signed/submission and donor digest/artifact readers with exact discriminated decoding. Donor hashing uses original captured JSONB token bytes; both signed A and fresh B remain bound. Historical readers never call a fresh gate, T27 or a signer. Exercise outcome, beneficiary, B/refund and remainder consumers through these unchanged envelopes.

SQL is not an account/XDR oracle: internally consistent supplied arithmetic is not funding proof. The host must derive gross principal, unissued IDs, actual fees, credits and account state from bound canonical readers before key access.

The U1 GREEN8 selection is 33 cases; 45 historical cases remain filtered and are not covered by that run. This document makes no GREEN claim. U2 still owns signed-journal and outcome compatibility, including distinct A/B authority in the genuine journals. U3 still owns one-shot HTTP transport and acknowledgement/reconciliation behavior.

T26 currently has no demonstrated common past-clock environment for real public SQL writes and SDK signing under S6's expired-time-bound restriction. A host clock port alone does not change PostgreSQL wall-clock gates. Do not override production clocks, weaken expiry/XDR checks, install a replacement toolchain, or claim seeded rows prove successive issuance. If an authorized isolated past-clock fixture is unavailable, retain separate SQL/expired-SDK evidence and leave integrated acceptance open.
