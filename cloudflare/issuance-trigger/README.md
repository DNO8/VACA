# Primary D1 issuance scheduler (local source only)

This source ships with `ENABLED="false"`, an empty `ISSUANCE_TARGET_URL`, no crons,
and an HTTP handler that always returns `404` with `Cache-Control: no-store`.
It shares no state, credentials, or schedules with refunds.

## Future activation — requires separate authorization

An authorized operator must verify primary A and its dedicated issuance scope, then
set `ISSUANCE_TARGET_URL` to the source-pinned public Supabase HTTPS origin plus
`/functions/v1/d1-custody/internal-issuance-tick` (no credentials, port, query, fragment,
normalized variants, or video/refund path). Provision dedicated Worker secrets
`ISSUANCE_GATEWAY_JWT` and `ISSUANCE_TOKEN`; the latter must match the host's canonical
unpadded 32-byte base64url trigger token. Do not reuse admin, refund or service-role
credentials. Only the literal string `true` enables calls. The future cadence is once
a minute (`* * * * *`), documented here only; no scheduler or enrollment is installed.

Each scheduled invocation sends one authenticated POST with body `{}` and no
caller-supplied identity, cursor, work limits or beneficiary. It has a 25-second
fetch-and-response deadline and never retries or polls. `redirect: 'manual'` lets
workerd return a redirect response without contacting its `Location` or forwarding
either credential. Only a non-redirected HTTP `200` with JSON media type and the exact body
`{"ok":true}` acknowledges a turn. That is **not** evidence of issuance or of a
currently observed claimable balance. Failure or a lost acknowledgment leaves the
result unknown to the Worker; the next independent scheduled turn resumes from
durable backend state. Overlapping callbacks do not share a Worker-side lease;
financial ownership remains enforced by the backend. Logs contain only fixed
phases, never credentials, URLs, request/response bodies, or exception details.

## Local verification

From the repository root, run both Node suites with mocked fetch and timers:

```sh
node --test cloudflare/issuance-trigger/test/*.test.mjs
```

For the native check, supply the absolute directory of a preprovisioned Miniflare
package (verified with Node v22.23.3, Miniflare 5.20261119.0-beta and workerd
1.20261119.1). The test fails if the module is unavailable; it does not install it.

```sh
timeout --kill-after=1s 28s env -i \
  MINIFLARE_MODULE_PATH=/absolute/path/to/node_modules/miniflare \
  "$(command -v node)" cloudflare/issuance-trigger/test/worker-native.test.cjs
```

The native check runs the source in local workerd with synthetic credentials, an
isolated environment and a fake outbound service. It checks one exact POST for
each scheduled turn, acknowledgment of the exact `200` ACK, and rejection of a
`302` without a request to its `Location`. This is local source verification,
not acceptance of a remote deployment or evidence of a financial outcome.
