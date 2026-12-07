# D1 remainder client

The existing Identity refund entry retains both explicit refund lanes. Full v2 and the unmounted status-only client use the selected custody profile; prior offline results are not verification of the CB merge.

## Custody-specific A/B selection

Full v2 and the passive status-only transport accept the optional custody
`profile`, defaulting to A without changing existing constructor calls. B uses
its pinned origin and `/functions/v1/d1-custody/video-auto` prefix, rejecting
foreign pool/namespace before wallet access or sending. The existing admin
surface selects the profile explicitly; switching clears presentation/reference,
never journals/shared holds, and is disabled during commands/confirmation in
either lane. No status-only screen or new navigation is added. See
[A/B custody profile](d1-b-custody-profile.md) for pins, API usage and tests.

## Delivery status

This is source implementation, not operational acceptance. The earlier implementation was delivered under an explicit stop on further checks; historical passing checks do not validate it. A subsequent bounded authorization reopens offline refund tests and demonstrated-defect corrections, not network, device, funds or backend verification.

The first preparation unit adds `test/refund_command_coordination_test.dart`: 13 test cases using existing public constructors, synthetic wallet fixtures, in-memory storage and an injected HTTP adapter. They cover both lane orders of concurrent full clients, permanent shared holds and one-use permits, acknowledgement/readback failures before refund signing/POST, legacy/conflicting records, lost-response recovery with explicit status/reconcile, passive construction, ineligible states and durable original-deadline binding. Preparation and correction round 1 left production source unchanged. The parent reports the initial 13 tests passed (exit 0); the broader refund suite recorded 47 passes/12 failures, and the new-test analyzer reported 19 trailing-comma INFO diagnostics (exit 1, no errors/warnings). Correction round 1 updated stale two-record persistence expectations, keyed dual-panel assertions and asynchronous widget settling, and added missing commas. Later results are recorded below; this initial failing run remains historical evidence. Shared fixtures remain unchanged. Broader UI/transport coverage requires its separate scope.

For correction round 2, the parent observed focused RED: 18 passes/2 failures (exit 1), specifically the v1 and v2 UTC RFC3339 cases. Both parsers now uppercase only the temporary `DateTime.tryParse` input for already-admitted lowercase `t`/`z`. The original wire deadline, exports/storage and exact immutable equality remain unchanged, as do calendar-overflow and non-UTC rejection. No test expectations were changed in the source-correction step. Parent job 3 subsequently observed focused GREEN (20 passes, exit 0), full suite 56 passes/4 panel failures, and one remaining analyzer comma INFO (exit 1).

At that checkpoint, S4 separately authorized two additional correction rounds without resetting the prior exhausted budget. Additional round 1 changes only the panel test async boundary and the remaining comma: gestures and consumer completion run through `tester.runAsync`, while frames, exact data/button assertions, confirmation and A→B→A response-discard checks remain explicit. Completion signals replace simulated-time pump loops; no production behavior or timeout is changed. Parent job 4 subsequently passed the focused panel checks and all 60 refund tests (exit 0); targeted analysis of `test/refund_command_coordination_test.dart` exited 0 with no issues. A later public-source isolated snapshot enabled independent inspection and eight reviewer-designed probes, executed by the parent and adjudicated PASS by the reviewer. The original preparation failures remain recorded. The historical independent report (`odd/evidence/d1-refund-offline-independent.md` at `907a4e3d770bd5b6c363a468f2ca496aa3b4ecfb`) is not included.

## Shared first-submission ownership

`RefundSubmissionGate` adds `d1.refund.submission.<sha256(original identity)>` alongside the existing `d1.refund.v1.*` records. The common record has exactly `version`, `lane`, and `baseline`. Its version describes this local container, not a relabeling of the backend receipt: a v1 baseline is parsed as v1; a v2 baseline as v2.

Both lanes use the same original TESTNET/namespace/pool/request identity and `RefundOperationQueue` in the current isolate. Reservation requires absence of both the shared hold and a legacy v1 record, a validated `not_started` baseline, acknowledged write and validated readback. Only then can the relevant journal mint a final, one-use permit. Transport consumes it before signing or network access.

A legacy record prevents a new v2 first POST without being modified. If the additive v1 hold survives but writing the old v1 record fails, the v1 consumer recovers from the shared baseline rather than acquiring a second permit. Conflicting or malformed records fail closed. There is no reset, deletion, TTL, lane switch, automatic retry or new original ID. Changing screens does not release the hold. Original donation facts and deadline must match subsequent observations, including across the two lane views.

This is local coordination only, not a cross-process/device CAS, backend idempotence or financial authorization. Another installation and actual provider/SQL/settlement behavior remain backend concerns.

## V2 transport

`RemainderHttpClient` signs a fresh v2 personal-wallet proof for each explicit action and posts once to `refund-remainder`, `refund-remainder-status` or `refund-remainder-reconcile` under the selected profile’s route prefix. It never relabels a v1 proof. A refund requires a final journal-issued one-use permit; it is consumed before signing, including when signing or transport subsequently fails.

Requests are limited to 8192 bytes, responses to 16384 bytes, with a 10-second transport cancellation timer, JSON/no-store admission, duplicate-key rejection and exact DTO/error validation. Status admits 200; reconcile admits 202 for pending/unknown, otherwise 200; refund admits 202 for pending/unknown, 409 for not_due/blocked, otherwise 200, never not_started. Observed refund facts must match the permit's original baseline. No interceptor retries, redirect, polling, protocol fallback or automatic reconcile exists.

HTTP 503 with exactly `{"error":"custody_unavailable"}` or `{"error":"initial_submission_unavailable"}` is recognized alongside `remainder_unavailable` for all three commands and the separate passive-v2 status consumer. Results retain the exact `errorCode`, null status and `unknown`/not-settled outcome. Exact body/HTTP validation, duplicate-key rejection and durable holds remain unchanged; recognition grants no financial authority or automatic retry. Parent offline checks passed all 32 regressions in `test/refund_host_errors_test.dart` and all 100 refund tests. Targeted analysis reported no errors or warnings and 17 style infos. Independent verification subsequently passed two standalone probes: a 42-case HTTP/cache/preflight matrix and cross-lane hold-hash/no-resubmission checks. This is the 100-test suite plus two separately executed probes, not a 102-test suite run. The historical `odd/evidence/d1-refund-host-errors-independent.md` report at the revision above is not included. Parent post-adoption execution and analysis remain pending. No rebuilt APK or live acceptance is claimed.

## Explicit consumer and recovery

`RemainderClient` exposes `status`, `requestRefund`, and `reconcile`. Every operation uses the same original-scope isolate queue as v1. A first refund intent observes a fresh status, binds its original donation/deadline to previously observed facts, requires `not_started` plus the explicit server action, then persists the common hold and consumes its one-use permit. Any existing v1 or v2 hold turns another refund intent into a status-only observation; it never selects the other lane or issues a second refund POST.

Errors stay unknown, never settled or zero. On error, the full v2 consumer offers only explicit status without a recorded hold, or status and reconcile with a recorded hold; the separate passive-v2 consumer offers no safe actions. A recorded uncertain attempt permits explicit signed status or explicit observational reconciliation, not automatic retry. Repeated views retain the same original facts in memory; durable holds bind them after restart. Current observations must match both the provided prior DTO and stored original facts. Raw transport cannot mint a permit.

## Administrative integration

`remainderClientProvider` passively composes the consumer, shared storage journal and existing personal-wallet signer. It uses the existing public configuration provider, never a service-role key. `remainderHttpClientFactoryProvider` is an injectable construction seam; its factory must return a fresh owned client. `remainderHttpClientProvider` retains that transport for the container lifetime and closes it on disposal. Construction alone does not read a seed, persist a hold, sign or send a command.

The existing known-reference `RefundAdminScreen` mounts `RefundRemainderPanel` alongside the v1 panel with the same original scope. Neither opening the screen, building either panel nor changing the reference triggers a command. The panels share the durable submission gate; showing both lanes is not permission to submit through both.

The remainder panel offers explicit status, advertised first-refund intent with confirmation, and explicit observational reconciliation. It passes its retained original DTO into the consumer, captures scope/generation across asynchronous work and ignores obsolete view results. Changing the view clears presentation only, never durable storage or an already dispatched operation. Busy feedback is local UI state, not backend authorization or distributed exclusion.

Original donor/payment references, original positive gross/deadline and nullable settlement facts remain visible. Unknown stays unknown, not zero or settled. After an uncertain recorded attempt, recovery is explicit observation/reconciliation rather than a second first POST. No automatic polling, lane switch, release, reset or new original identity is offered.

The offline results above cover mocked protocol and widget cases, not live backend, on-device provider/dialog behavior or financial journeys. The full refund suite passed in the recorded parent run; bounded independent verification is complete as described above. Neither result establishes live financial acceptance or an updated installed APK. Historical v1/passive-status/layout evidence does not validate the new integration. Actual backend/private-provider activation, app execution and operational acceptance remain separate. See [the v1 integration guide](d1-refund-client.md) for the unchanged wire contract and historical evidence boundaries.

## Existing boundaries

The old passive `RemainderStatusClient` remains separate. No client signs with the pool key or constructs a pool transaction. No backend handler, `/status`, runtime, index, migration, provider capability, environment, dependency, D3 flow or phone setup is changed by this unit. Missing/unknown accounting is never zero and an observed refund is not full settlement.
