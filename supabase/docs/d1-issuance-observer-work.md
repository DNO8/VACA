# Select and persist one A issuance event per tick

Migration 069 schedules immutable 068 events; it cannot prepare, issue, release ownership, or refund. Call both RPCs as `service_role` with the already authenticated `p_actor`, `p_namespace`, `p_pool`. The database requires live 062 enrollment, the exact locked pool, READ COMMITTED, and 068's pinned observer binding.

## Driver sequence

1. Call `d1_select_issuance_observer_work(p_actor, p_namespace, p_pool)`. `idle` means no eligible event; `held` means an active owner prevented selection. Neither carries work or authorizes a fallback. `selected` returns one event. Run the issuance processor only for `disposition: ready`; forward its exact tx/op/incident, and correlate any returned `request_id` with the canonical request.
2. Call `d1_record_issuance_observer_progress(p_actor, p_namespace, p_pool, p_operation_id, p_version, p_report)` with the selected version. The closed report is `{phase, request_id}`: use the T15 phase and its returned UUID, or `retry` / `pre_admission_expired` with a null request ID. `retry` refreshes canonical facts without a host assertion. A `403`/`42501` scope failure aborts scope work; don't convert it or generic 4xx responses into expiry/failure. Don't send raw errors, timestamps, IDs from unrelated journals, or evidence blobs.
3. Persist a T15 `cb_observed` report **before** attempting retirement. After the separate retirement operation, report `retry` with the newly returned version to refresh retirement. Either order is recoverable, but `complete` requires both facts. A stale `40001` (`issuance_observer_work_stale`) means reselect on a later tick, not retry a mutation blindly. Malformed or unsupported reports fail with `22023` (`invalid_issuance_observer_progress`); neither rejection changes work or financial rows.

## Reply contract

Both RPCs return `{kind: "d1_issuance_observer_work", revision: 1, status, work}`. `work` is null for `idle`/`held`, otherwise an object on `selected`/`recorded`:

| Fields | Meaning |
| --- | --- |
| `operation_id`, `transaction_hash`, `memo_hash`, `confirmed_at`, `ledger` | Immutable event identity; `operation_id` is a decimal string, time is Unix seconds. |
| `incident_id`, `request_id`, `attempt_id`, `outcome` | Nullable. Exact 063 provenance precedes current incident and deadline; outcome is `success` or `failed` only from the bound journal. |
| `version`, `due_at`, `disposition`, `last_phase` | Decimal CAS string, RFC 3339 timestamp or null, work disposition, and strongest accepted/derived T15 phase or null. |
| `cb_seen`, `retired` | Historical trusted positive host report and separately validated canonical retirement. Neither proves current CB availability. |

`ready` may be newly preparable or already admitted. `unresolved`/`ambiguous` cool down and can resolve only a null incident through a unique canonical memo match. `manual_review` (including failed issuance and foreign/manual payments), `expired_unprepared` and `complete` are not reselected. An expired unprepared event has no new deadline, failed issuance, or refund. Phases: `discovery_pending`, `history_pending`, `submission_acknowledged`, `submission_unknown`, `attempt_pending`, `issuance_failed`, `included_unobserved`, `cb_observed`. A lost acknowledgement may have no visible attempt; acknowledgement is not inclusion.

An active owner takes precedence; an unmatched, manual, failed or cooling owner holds the pool without exposing foreign journals or bypassing ownership. Otherwise order by due time (untracked events start at confirmed time), then operation ID in database order. A successful selection or report advances the version and puts retryable work 30 seconds out by the database clock. Only one row is materialized or updated; the query can still scan index entries to find a due candidate. This scheduling metadata is **not** a financial lease; the existing durable claim still arbitrates concurrent ticks.
