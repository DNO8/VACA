# Scan one automatic-issuance observer page

`createAutomaticIssuanceObserver({ actor, namespace, pool }, { client, source })` binds a trusted backend to one [068 observer scope](d1-issuance-observer-admission.md). It returns a zero-argument async callback, not a route or scheduler. Only the database verifies live 062 enrollment; the adapter checks canonical namespace and distinct Stellar public keys, not authentication.

## What one invocation does

1. Call `client.rpc("d1_load_issuance_observer", { p_actor, p_namespace, p_pool })` and validate its exact revision-1 state. Bootstrap is version `"0"`, cursor `"0"`, null checkpoint and incomplete coverage.
2. Call the captured `HorizonDiscoverySource.readPage({ pool, firstLedger, checkpoint })` once with a detached checkpoint. Keep **every** record in order, including ignored and below-floor records. Use only the incoming hash memo as `memo_hash`; all other memos become `null`. Only an empty source page reports complete.
3. Call `d1_commit_issuance_observer_page` once with the same identity, the loaded decimal string `p_version`, and the exact 068 projection in `p_page`. Return the detached, frozen `AutomaticIssuanceObserverState` only when it echoes the expected next version, scope, floor, checkpoint and completeness.

The source port must be a trusted canonical observation capability. The adapter validates its page and record DTOs, not raw Horizon provenance a second time. It does not serialize or forward raw envelopes. `coverage_complete` describes the scan at this checkpoint, **not** preparation, submission, issuance, retirement or claimable-balance presence.

## Failure behavior

| Condition | Result |
|---|---|
| Nonzero callback arguments | `CustodyError("invalid_request", 400)`; no I/O |
| Invalid factory input, malformed or failed load/source | `CustodyError("automatic_issuance_observer_unavailable", 503)`; no commit |
| Failed commit (including `40001`), throw, lost or invalid receipt | Same 503; **no** same-invocation retry, readback or compensation |

After an ambiguous commit, only the next invocation loads a fresh state/version and reads a new page. No host, signing, payment processing, SQL, or B/refund behavior changes.
