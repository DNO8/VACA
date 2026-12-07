# Automatic issuance retirement proof preparation

`createAutomaticIssuanceRetirementProof` binds the authenticated service actor, namespace, pool and request in trusted host code. Its returned operation takes no arguments. `loadJournals` supplies the internal 030 signed, 031 attempt and 032 outcome receipt bodies (`null` for absent rows); `loadDiscoveryState` supplies the current namespace's discovery state. Never populate these ports, the context, the clock, the verifier or the account source from an HTTP body. This module does not grant authorization: the composing host must supply authorized, provenance-bound storage reads. Historical receipt actors and signing/attempt snapshots need not be identical.

Both first and historical preparations reconcile the receipt identifiers, reservation and nested preparation request/pool bindings (including the allocated receipt), verify the signed envelope digest, and use `parseInitialIssuanceOutcome` by default to verify the exact stored envelope, included result and deterministic CB ID. The decoded outcome must match the full stored outcome. This is SDK consistency evidence on internally stored records, not independent chain consensus or evidence of a presently unclaimed CB.

| Rejection | Meaning |
| --- | --- |
| `409 automatic_issuance_retirement_pending` | No attempt or outcome; expiry alone proves nothing. |
| `409 automatic_issuance_retirement_unknown` | Attempt exists, but no persisted included outcome. |
| `409 automatic_issuance_retirement_failed` | Exact included failure verified; never eligible. |
| `503 automatic_issuance_retirement_proof_unavailable` | Invalid, inconsistent, stale or unavailable evidence. |

After verified success, the existing `readAccountAtCheckpoint` reads the bound pool against the current discovery checkpoint and checks the latest header after reading the account. The proof is the immutable `{namespace,pool,networkPassphrase,anchor:{sequence,hash,closedAt},sequence,lastModifiedLedger}` projection of that read and the bound namespace. Required account and anchor fields must be own enumerable data properties; accessors are rejected without execution. Account sequence remains a canonical decimal string. Compare against the transaction's actual inclusion ledger/time, not the historical observation's page anchor. The head must be strictly later, its close time nonregressing, the account last-modified ledger inside the inclusive inclusion/head range, and the observed account sequence at least the consumed reservation. After the read, the trusted epoch-second clock must satisfy `now < anchor.closedAt + 30` and `anchor.closedAt <= now + 2`. There are no synthetic timestamps and no old donation deadline cap.

No retries, fallback, signing, submission, retirement write or route wiring. Host proof cannot establish database lock state: a later private kernel must independently match persisted complete history and checkpoint and recheck time after acquiring locks. Per-call revocation cannot cancel an already authorized external action.

Positive host tests use an injected verifier and are not positive cryptographic SDK acceptance. The default SDK rejection of opaque SQL fixture bytes and the real account reader's behavior are tested offline.

`automatic-retirement-sdk.test.ts` exercises the default SDK verifier with synthetic signed TESTNET fixtures whose transaction bounds expired in January 1970. The positive case and unsigned, foreign-signature and forged-CB-ID rejection cases run offline; account/journal ports remain fixtures. This proves local cryptographic validation, not a live inclusion, CB observation or retirement.
