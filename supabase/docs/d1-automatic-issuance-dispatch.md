# Dispatch automatic issuance journals with live service authority

Migration `065` adds one `service_role` RPC for requests admitted by `d1_prepare_automatic` (`063`). It does not authenticate a host, sign or submit transactions, retire a sequence owner, or prove a claimable balance exists. The trusted backend must authenticate the service actor before calling it.

## RPC contract

Call `d1_automatic_issuance(p_actor, p_namespace, p_pool, p_request_id, p_operation, p_payload)` with the exact enrolled actor, current pool and original automatic request UUID. `p_operation` is an original journal RPC name from `064` (15 request operations and 11 namespace operations, excluding the key validator). The dispatcher returns the selected core's receipt unchanged, including SQL `NULL` where the core returns it.

| Argument | Rule |
|---|---|
| `p_payload` | JSON object containing only the selected operation's non-identity `p_*` arguments. Use `{}` when there are none. Do not send the original actor, namespace or request fields in the object. |
| Text / `p_attempt_id` | JSON string; `p_attempt_id` must parse as a UUID. |
| JSONB | Forwarded unchanged, including explicit JSON `null`, for canonical validation. |
| List options | Missing `p_after` and `p_limit` default to `"0"` and `100`. An explicit `null` is invalid. `p_limit` must be an integer JSON number; the core still checks its range. |

Examples: use `d1_register_issuance_intent` with `{}` or `d1_reserve_issuance_sequence` with `{"p_observed_account_sequence":"2"}`. A namespace operation also needs the original automatic `p_request_id`: it authorizes access to the namespace, not just that request's history. In particular, the active owner returned by `d1_load_active_issuance_sequence` may be a different request; the lookup does not authorize dispatch on that request's behalf.

## Checks and limits

| Rejection | SQLSTATE / message |
|---|---|
| No live exact scope or matching automatic and canonical preparation | `42501` / `unauthorized_issuance_service_scope` |
| Operation outside the fixed journal set | `22023` / `invalid_automatic_issuance_operation` |
| Wrong payload shape, key set or argument type | `22023` / `invalid_automatic_issuance_arguments` |

The guard locks enrollment, then the current pool, then the matching preparation and provenance. Revocation that wins first denies even a replay; revocation that waits for dispatch cannot undo that transaction. No manual or historical preparation is adopted. The private cores retain ownership, deadline, fee and attempt rules, and the original manual and refund RPCs keep their own authorization. The isolated `automatic-issuance-dispatch.test.cjs` suite exercises both lock orders, argument and ACL denials, all 26 mappings, and the existing manual/refund boundary.
