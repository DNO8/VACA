# Automatic issuance tick authentication (unmounted)

Automatic issuance defaults to off. The tick may wake a future autonomous backend observer, separate from the B refund trigger. This unit does not mount a route, start an observer, sign, or access the database.

## Trusted host composition

1. Call `readAutomaticIssuanceConfiguration(getEnv, publicPool)` once with the host's trusted public pool. Missing or exact `false` returns `null` after reading only the flag. Malformed configuration throws `automatic_issuance_configuration_unavailable` without retaining details.
2. In the disabled or misconfigured case, do not construct the issuance observer or its dependencies; use `createAutomaticIssuanceHttp()` for an inert handler if an endpoint is mounted later.
3. When enabled, bind backend-owned state to the frozen actor, namespace and pool. Pass only `{ token, runTick }` to `createAutomaticIssuanceHttp`; `runTick` is a zero-argument async closure. The adapter captures its function and token once (no `this` receiver), invokes it at most once per accepted request and does not serialize its result.

| Setting | Requirement |
| --- | --- |
| `D1_AUTOMATIC_ISSUANCE_ENABLED` | Exact `true` enables; missing or exact `false` disables. |
| `D1_NAMESPACE` | Canonical lowercase hyphenated UUID. |
| `D1_POOL_PUBLIC_KEY` | Canonical Stellar public key, matching the trusted host pool. |
| `D1_ISSUANCE_SERVICE_ACTOR` | Canonical Stellar public key, distinct from the pool and configured `D1_REFUND_SERVICE_ACTOR`. |
| `D1_ISSUANCE_TRIGGER_TOKEN` | Dedicated 32-byte random secret encoded as canonical unpadded base64url (43 characters). Must not equal `D1_REFUND_TICK_TOKEN` or the configured Supabase service-role, anon, secret, or publishable key. |

Never expose or log the configuration or token. A gateway bearer or API key may let a request reach the host, but neither it nor `x-d1-refund-token` authenticates issuance. The only tick credential is `x-d1-issuance-token`. The database `service_role` is transport, not the issuance actor. A valid tick token does not prove database enrollment: every issuance database operation in the later composition must pass the live migration 062 gate for the exact actor, namespace and pool, without admin/refund fallback or auto-enrollment.

## HTTP contract

Send `POST` with a single `x-d1-issuance-token` header and the UTF-8 body `{}` (JSON whitespace allowed; maximum 1024 bytes). No query or fragment. Payment identity, cursor, request ID, limit, and proof stay in the backend. The handler is route-agnostic; no path is reserved by this unit.

| Status | Exact JSON body | Meaning |
| --- | --- | --- |
| 200 | `{"ok":true}` | Callback resolved; not proof of CB creation or observation. |
| 401 | `{"error":"unauthorized"}` | Missing, malformed or wrong issuance credential; no body read. |
| 400 | `{"error":"invalid_request"}` | Authenticated input is not the supported empty-object request. |
| 413 | `{"error":"request_too_large"}` | Authenticated body exceeds the byte cap. |
| 405 | `{"error":"method_not_allowed"}` | Non-POST; includes `Allow: POST`. |
| 503 | `{"error":"issuance_tick_unavailable"}` | Missing/invalid capability or internal failure; no details or retries. |

All responses are JSON with `Cache-Control: no-store`. Future host integration still needs exact route dispatch, gateway configuration, durable observer state and live-gated DB operations; nothing here enables deployment or financial execution.
