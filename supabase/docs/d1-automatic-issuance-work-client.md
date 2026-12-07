# Select and record automatic issuance work under one service scope

Use `createAutomaticIssuanceWork(scope, client)` after host authentication. It snapshots the actor, namespace and pool and binds the existing custody client's RPC method. Migration 069 rechecks live authorization; construction does not grant membership.

1. Call `select()` with no arguments. `idle` and `held` return `work: null`; `selected` returns a frozen work receipt. The receipt may still be non-processable: inspect its disposition.
2. Pass that exact work object and a closed `{ phase, request_id }` report to `record()`. Do not clone or persist the object as a selector. A valid report consumes it before sending the RPC, including when the commit acknowledgement is lost.
3. Use the returned receipt if another record is needed (for example a retry report to refresh canonical retirement). On failure stop; do not replay or read back within the failed invocation. A later invocation starts with durable selection.

| Result | Meaning |
| --- | --- |
| `400 invalid_request` | Invalid method arguments; no RPC and no consumption. |
| `403 unauthorized_issuance_service_scope` | Exact SQL `42501` scope denial. |
| `503 automatic_issuance_work_unavailable` | Invalid configuration, stale or malformed response, or transport failure; no raw details. |
| `complete` | SQL reported both historical CB observation and canonical retirement, not current CB availability. |

`submission_unknown` does not imply an attempt exists. `manual_review` can retain historical `cb_seen` while suppressing conflicting current journal evidence. Reports do not create canonical outcome evidence; SQL remains its authority. An `included_unobserved` acknowledgement must carry canonical `success` evidence, not merely a non-regressing attempt phase. This client does not mount a tick, submit transactions, or check live CB availability.
