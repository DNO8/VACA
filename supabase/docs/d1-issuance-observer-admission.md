# Persist the issuance observer without admitting donations

068 adds two `service_role`-only RPCs. They require read-committed transactions and an authenticated, live 062 issuance scope. This is a Testnet observation queue, separate from all B/refund, manual and issuance journals. It does not grant authority to prepare or issue anything.

## Observer loop

1. Call `d1_load_issuance_observer(p_actor text, p_namespace uuid, p_pool text)`. Use the returned pool, registered `first_ledger` and nullable `checkpoint` with `HorizonDiscoverySource.readPage`. Bootstrap is version `"0"`, cursor `"0"`, null checkpoint, incomplete; do not substitute B's cursor. The scope gate locks enrollment and the current pool before the observer row. Revocation rejects access; a different enrolled actor/pool or changed first ledger cannot rebind the state.
2. Project the **entire** canonical `readPage` result in its original order, including ignored operations and records below the first ledger. Submit only from the trusted backend, not from user input.
3. Call `d1_commit_issuance_observer_page` with the same identity, `p_version bigint` (send the returned decimal string, not a JS number), and `p_page jsonb`. On success use the returned state. On `40001` reload and re-read; don't rewrite the old page's cursor/version. Each accepted page increments version once, including an empty page.

## Wire contract (revision 1)

| Object | Exact fields |
|---|---|
| Page | `revision: 1`, original `from_cursor`, `to_cursor`, `through_ledger`, `ledger_hash`, `closed_at`, original result `complete`, `records` (0–50, at most 32 KiB for the JSONB page text) |
| Record | `type` = `operation.kind` (`incoming_payment`, `outgoing_payment`, `account_created`, `quarantined`); original `paging_token`, `operation_id`, `ledger`, `transaction_hash`; `confirmed_at` = `operation.confirmed_at`; `memo_hash` = verified `operation.memo.value` only for incoming + `operation.memo.type === "hash"`, otherwise `null` |
| RPC result | `kind: "d1_issuance_observer_state"`, `revision: 1`, `actor`, `namespace`, `pool`, `first_ledger`, `version` (decimal string), `cursor`, `coverage_complete`, `checkpoint` = `null` or `{cursor, through_ledger, ledger_hash, closed_at}` |

`complete` is true only for an **original empty** page (not a short or filtered page). The end cursor is the last record token or the unchanged start for an empty page. Tokens are canonical uint64 decimal strings; operation ID equals its token, with matching uint32 ledger and nonzero transaction/operation components. Hashes are lowercase 64-hex. Times are the source's already calendar-validated integral UTC epoch seconds (`0`–`253402300799`), not timestamps to parse again. Repeated heads must agree on hash/time; advancing heads require later time and a different hash. Records can't appear at or below a previously complete head. SQL validates represented edges/order; only the pinned source can attest that intermediate operations weren't omitted.

## Durable result and failures

- Closed RLS tables: `d1_issuance_observer_state` holds the immutable per-namespace actor/pool/first-ledger binding and CAS state; `d1_issuance_observer_events` holds immutable operation TOID, namespace (which binds its pool), transaction/memo hashes, confirmation time, initial `resolution` and nullable `incident_id`. There is no app table access or work-selection API.
- Only incoming hash memos at or above `first_ledger` create events. Exactly one incident-row hash match yields `resolved`; zero yields `unresolved`, multiple `ambiguous`. Neither hold blocks cursor advance. Exact duplicates preserve the original resolution; conflicting identity fails the whole page. Text memos (including `D1OPS`) never create events. No beneficiary, amount, request ID or issuance status is accepted or changed; T9 must reverify the actual full payment and registered beneficiary before preparation.
- Failures roll back observer changes: malformed page `22023 invalid_issuance_observer_page`; stale version or from-cursor `40001 issuance_observer_stale`; mismatched immutable state `23505 issuance_observer_binding_conflict`; conflicting event `23505 issuance_observer_event_conflict`; invalid/revoked/currently wrong scope `42501 unauthorized_issuance_service_scope`; incompatible isolation `25000 issuance_observer_isolation_required`. Migration ACL drift fails atomically with `unexpected_issuance_observer_acl`.

No processing, re-resolution, retirement, lease, deadline renewal, host wiring, or funds movement is added. SQL fixtures are opaque contract tests, not Horizon, cryptography or CB evidence.
