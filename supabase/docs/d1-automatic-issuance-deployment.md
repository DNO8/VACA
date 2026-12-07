# Primary D1 automatic issuance endpoint

The served deployment runtime accepts the same primary A issuance tick at exactly two
`POST` paths:

- `/functions/v1/d1-custody/internal-issuance-tick` — public mount.
- `/d1-custody/internal-issuance-tick` — forwarded mount, without `/functions/v1`.

Both mounts share the authentication, input validation, and acknowledgment contract below.
Matching is exact, not suffix-based: the bare path, trailing slashes, extra suffixes,
percent-encoded names, and doubled slashes are rejected. Neither the direct `video-auto`
runtime nor nested `/video-auto/internal-issuance-tick` routes admit issuance. Existing
manual and refund routes retain their separate settings and proof requirements.

- The mount is inert by default. Only `D1_AUTOMATIC_ISSUANCE_ENABLED=true`, a distinct
  `D1_ISSUANCE_SERVICE_ACTOR`, and a dedicated `D1_ISSUANCE_TRIGGER_TOKEN` (canonical
  base64url of 32 bytes) can configure it. Namespace and pool must match the pinned A host.
  Bad or missing issuance settings disable only issuance; they do not change startup or
  availability of manual or refund routes. Live scoped database authorization is separate.
- The caller sends the token in `x-d1-issuance-token` and an empty JSON object (`{}`).
  No query, cursor, payment, incident, or other caller-supplied data is accepted. The
  [HTTP contract](d1-automatic-issuance-authentication.md) defines the bounded error responses.
- One authenticated turn scans one canonical page, selects persistent work, and uses
  only backend-selected hints. It reuses the host's validated operating credit reference,
  team funder and lazy pool-bound signer. Issuance retirement still loads any saved receipt
  first and refreshes its own request-bound, freshly anchored coverage before retiring;
  observer coverage is not retirement evidence.

`200 {"ok":true}` acknowledges a completed turn, including an idle turn. A confirmed pool
payment, persisted preparation, transaction submission, positive inclusion, and a current
claimable balance are distinct facts. The response proves none of them. A failed turn does
not retry within the request; future ticks depend on durable state and journals.

This is local source preparation, not runtime activation. Deployment, service scope
enrollment, provisioning, scheduling, and any real execution require separate authorization.
