# Retire a positively included automatic issuance

Use `createAutomaticIssuanceRetirement(scope, { client, now, source?, fetcher? })` only in a trusted backend **after** authenticating the actual issuance service actor and binding its namespace, current pool and automatic request UUID. Call the returned function with no arguments. This unit does not mount a route; a `service_role` client alone does not authenticate an HTTP caller.

## One invocation

1. Load retirement first. A valid saved receipt returns `retired` without reading journals, the clock, the account or any successor. SQL rechecks live scope even on replay.
2. If absent, verify the canonical stored journals using the default Stellar SDK. `attempt_pending`, `outcome_unknown` and `outcome_failed` leave ownership held and never advance coverage.
3. After positive inclusion, run at most one canonical financial discovery page and one transaction-history page through the request-bound issuance facade. `discovery_pending` or `history_pending` means more work is needed; no retirement is attempted. Both journals must cover the same fresh post-inclusion head; their cursors need not match.
4. Obtain the fresh account projection through the retirement proof helper and submit exactly one retirement RPC. A conflict, timeout or invalid response is never retried in the same invocation. A later invocation always starts at step 1, including after ambiguous transport failure.

Results are frozen `{ phase, request_id }` values; `retired` adds the detached `receipt`. Errors: `invalid_request` (400), `unauthorized_issuance_service_scope` (403), `automatic_issuance_retirement_conflict` (409), or `automatic_issuance_retirement_unavailable` (503). An unavailable write does not prove it failed to commit.

## SQL boundary

Migration 067 adds two `SECURITY DEFINER` RPCs with an empty search path, executable by `service_role` (apart from the database owner/administrators):

| RPC | Named inputs | Output |
|---|---|---|
| `d1_load_automatic_issuance_retirement` | `p_actor`, `p_namespace`, `p_pool`, `p_request_id` | Saved receipt or SQL `NULL` |
| `d1_retire_automatic_issuance_sequence` | Same inputs plus internal `p_observation` JSONB | Immutable receipt, or rejection |

The wrappers delegate to the pinned [066 cores](d1-private-issuance-retirement.md). 066 owns the live scope and provenance gates and atomically fences the consumed reserved sequence and removes only the retiring owner. No dispatcher operation or table/core grant is added; manual behavior and payment deadlines are unchanged. There is no TTL release, floor reset, signing, submission, or claim that a CB is currently available. Local tests use isolated PostgreSQL evidence or synthetic expired TESTNET signatures only.
