# Preserve the deployed D1 host when adding automatic refunds

[`deployment-index.ts`](../functions/d1-custody/deployment-index.ts) is the proposed delivery entrypoint. It combines the retained v4 issuance/manual host with the automatic-refund engine. The existing `index.ts` and shared runtime are not interchangeable deployment entrypoints.

**Historical verification only:** The donor mount had bounded acceptance. Independent video routing had 13 parent tests, 78 unchanged manual-route observations, 3 independent probes and their exact 3-test parent replay; earlier verifier setup failures remain recorded. During the v19 window, owner-controlled B enablement was followed by A/config200 and B/config200 with distinct expected pools. The owner reported automatic refunds off. None of this establishes current deployment state, activation readiness or financial acceptance.

## Preserved boundaries

| Boundary | Composition |
|---|---|
| Public scope | Selected Testnet project, pool, namespace, first ledger, creation operation and funder are pinned in `deployment-runtime.ts`. Environment mismatch prevents startup. |
| Initial issuance | Verify the wallet proof, read outcome/attempt, then prepare only on absence: complete discovery/history, genuine creation credit, matching account checkpoint, coordinator and fee commitment. Existing engines still own signing/submission. |
| Manual refunds | Both existing runtime wrappers mount all six exact paths, forwarding the original request. Only manual verified remainder uses financial evidence without age expiry. Full-gross refunds retain the finite 30-second evidence window. Both retain the two-second future tolerance, fee100, request-time transaction lifetime of 60 seconds and original confirmation+300 cutoff. The future-refund commitment remains 300 stroops. |
| Signing | Initial/manual signer lazily reads `D1_POOL_SECRET_SEED`, verifies the requested pool and secret-derived key. It never borrows automatic-refund credentials. |
| Automation | The selected runtime accepts `/functions/v1/d1-custody/internal-refund-tick` and `/d1-custody/internal-refund-tick`, normalizing only the latter before the canonical-only automatic HTTP handler. Method, headers, body bytes and query/fragment remain subject to that handler's unchanged guards. Disabled/malformed configuration leaves it503 without disabling initial/manual routes. The fixed original-confirmation policy, paging and lane eligibility are unchanged. |
| Public responses | Config keeps its exact three fields, wildcard CORS and no-store. Administrative `/status` remains disabled. The signed historical donor route is mounted as described below. Startup failure remains503 `custody_unavailable`; tick-only failure remains503 `refund_tick_unavailable`. |

## Manual remainder financial evidence

The host passes a separate policy with `maximumAgeSeconds: null` only to the
verified-remainder runtime. New remainder evidence retains the required JSON
`null` fields; this does not rewrite or extend previously saved finite evidence.
Initial issuance and full-gross manual refunds still receive the original finite
30-second policy. Other callers of the generic remainder runtime keep their
existing age policies.

Removing the age limit does not remove the two-second future tolerance,
monotonic time and chronology checks, the saved confirmation+300 wait, or
transaction validity (new manual transactions still use `now() + 60`). Existing
wallet, membership, provider, post-await and one-shot submission checks remain
in place. This source composition is not evidence of activation or deployment.

## Signed historical donor lookup

The host now supplies its existing private RPC client and trusted pool/namespace/clock
to the existing `donorPaymentHttp` through `createCustodyHandler`. Both
`/donor-payment-status` and `/functions/v1/d1-custody/donor-payment-status`
require the existing personal `donor_payment_status` proof and known original
payment transaction hash plus operation ID. This does not enable administrative status.

The reader authenticates the wallet before the single `d1_capture_donor_payment`
capture, then validates stored ownership, original payment, allocations and issuance
evidence before returning the allowlisted historical DTO. No new SQL, signer,
provider lookup, execution, automatic retry or reconciliation is added.

The current implemented error contract is 400 `invalid_request`, 401
`invalid_signature` or `stale_request`, 405 `method_not_allowed`, and sanitized
503 `donor_payment_unavailable` for capture/projection failure, including absent
or foreign payment evidence. Migration054 cannot certify the older proposal's
404 `payment_not_found`; consumers must not treat503 as proof of absence.

Historical issuance success and `readAt` do not establish live claimable-balance
availability, refund eligibility or permission to clear a financial hold.
Wallet-wide discovery is not provided. Donor verification was accepted separately,
with its recorded limitations; do not rerun it as part of routing work.
Earlier v4 parity evidence below predates this intentional donor-route difference.

## Independent video routes

Keep manual clients on their existing paths. The second host's public prefix remains
`/functions/v1/d1-custody/video-auto`. The router also reserves B ownership under
`/d1-custody/video-auto`, the function-name mount described in the
[Supabase routing documentation](https://supabase.com/docs/guides/functions/routing).
Both forms forward B to the existing canonical downstream paths; A requests stay
unchanged. Bare `/video-auto` is not a supported B alias. Follow either B prefix by
exactly one of:
`config`, `prepare`, `issue`, `reconcile`, `status`, `donor-payment-status`,
`refund`, `refund-status`, `refund-reconcile`, `refund-remainder`,
`refund-remainder-status`, `refund-remainder-reconcile`, `internal-refund-tick`.
The router translates only the pathname; original body bytes, method, headers and
query remain intact. Existing handlers own authentication and method validation.
`status` stays disabled. Unknown, nested, trailing and encoded video routes return
404 `not_found` without entering the manual host. A missing host returns503
`custody_unavailable` independently; malformed tick-only settings disable only that tick.

Run the isolated real-router checks with inert handlers:

```sh
node --experimental-vm-modules --test supabase/tests/integration/deployment-function-mount*.test.cjs
```

These assert ownership for both mounts, strict rejection, one-time factories and
unchanged opaque body bytes, method, headers and query (including an empty `?`).
They do not load SDK/financial handlers or prove hosted readiness. In the bounded
v17 check, A returned200 but B returned404; the agreed fallback restored old code
as v18 and A returned200. The function-mount gap explains that response signature
locally, but the application-internal v17 URL was not captured. The separately
authorized combined v19 candidate then returned A200 and expected disabled-B503,
both no-store. Subsequent owner-controlled B enablement checks returned A200 and
B200 with their respective pools, TESTNET and TTL300, both no-store. These config
checks do not authorize financial activity or prove automatic-refund readiness.

| Trusted setting | Required value or role |
|---|---|
| `D1_VIDEO_AUTO_ENABLED` | Exactly `true`; absent/other values leave B unavailable. |
| `D1_VIDEO_AUTO_POOL_PUBLIC_KEY` | `GAYWVFBP2YPYMU245D6AOE7WWTVZOWGPVIFVGOH5EFFSSQ3VZAVR5JCW` |
| `D1_VIDEO_AUTO_NAMESPACE` | `8126a1f4-ed8a-41ec-905b-9ad3442e5e6e` |
| `D1_VIDEO_AUTO_FIRST_LEDGER` | `5859490`; fixed creation operation is `25166317921255425`. |
| `D1_VIDEO_AUTO_OPERATING_FUNDER` | Explicitly approved public team funder, not the pool. No inherited default. |
| `D1_VIDEO_AUTO_OPERATING_OPERATION_ID` | Genuine separate native D1OPS credit reference; canonical uint64 at/after the first ledger, never the creation operation. |
| `D1_VIDEO_AUTO_POOL_SECRET_SEED` | Human-provisioned B initial/manual signing capability; read lazily and checked against B. Never put its value in this document. |
| Automatic settings | Each existing `D1_*` automatic setting becomes `D1_VIDEO_AUTO_*`, e.g. `D1_VIDEO_AUTO_AUTOMATIC_REFUNDS_ENABLED`, `D1_VIDEO_AUTO_REFUND_SERVICE_ACTOR`, `D1_VIDEO_AUTO_REFUND_TICK_TOKEN`, `D1_VIDEO_AUTO_REFUND_POOL_SECRET_KEY`. See [complete automatic settings](d1-refund-automatic-configuration.md). |

Only SUPABASE_URL and the backend service capability are shared. No B D1 setting
falls back to A. Automatic signing remains separate from initial/manual signing.
Pool selection is never accepted from an HTTP override.
The optional host `operatingCreditOperationId` defaults to the creation reference
for unchanged A. B supplies a separate reference, but the existing journal still
requires anchored, genuine D1OPS evidence from a trusted funder. A reference is not
credit admission; B's creation balance has memo:none and is not operating credit.

The selected B is the replacement pool above. The previous B namespace
`3c6f6494-1712-4a1c-ab8e-560a1b8b072e`, its registration, enrollment and payment
remain historical records; this source change neither reassigns nor deletes them.
Replacement registration, service enrollment and the separate 100 XLM D1OPS
payment were confirmed. Its operating operation is `25174263610757121`, distinct
from account creation; admission to the operating-credit journal is still pending.
Preparatory Supabase settings are human-reported saved, not independently read back.

**No activation readiness was established.** In the historical B enablement window,
both config endpoints passed; automatic refunds were to remain disabled
(`D1_VIDEO_AUTO_AUTOMATIC_REFUNDS_ENABLED=false`). Config success was not journal
credit admission or trigger acceptance. Exact packaged-runtime and historical-trigger
proofs were deferred, not passed; private Cloudflare provisioning and integrated
financial acceptance were unverified.
Client absolute routes need deliberate owner-side adaptation; a project URL change
alone does not redirect them.
This feature does not reset lane fences, change economics or resume concurrency.

## Edge startup compatibility

Keep `deployment-global-compat.ts` as the **first side-effect import** in the
entrypoint. Bundled Stellar SDK 13.3.0 reads Node's `global` while its modules
initialize. Its pinned stellar-base/base32 public-key decoder also expects bare
`Buffer`, which an Edge worker need not expose. The compatibility module supplies
`globalThis` and the native `node:buffer` Buffer only when the corresponding global
property is absent. Existing bindings, including getters and undefined values,
are preserved without being read. Its only import is the native buffer module;
it has no configuration/network access. An assignment in the entrypoint body
would run too late for static imports.

From the repository root, with Node 22.23.3, run the isolated ordering regression:

```sh
node --experimental-vm-modules --test supabase/tests/integration/deployment-global-compat.test.cjs supabase/tests/integration/deployment-buffer-compat.test.cjs
```

The regression evaluates the real entrypoint with inert dependency modules and a
serve-registration recorder. It checks ordering, repeated initialization and
existing global/Buffer bindings without dispatching requests or accessing credentials.
The isolated real public decoder failed without Buffer and decoded the exact
32-byte A public key with this shim. That is not a captured production exception
or proof that no other host-construction failure remains.
It is not a complete Edge worker or financial-runtime test. Verify the emitted
bundle's initialization order separately; do not patch generated or vendor files.
The v11 startup failure was rolled back as v12. The compatibility candidate v13
returned controlled503 for A and was restored to prior code as v14, where A/config
returned200. During the later v19 window, controlled checks confirmed A and enabled B config200
with distinct expected pools. This is not evidence of current runtime or financial readiness.
Historical recovery evidence in `odd/tasks/d1-replacement-binding-recovery.md` is not included.

## Sanitized manual startup diagnostics

The delivery entrypoint emits at most one fixed line per failed manual factory:

```text
d1_manual_startup_failure stage=sdk_client category=construction
```

Stages identify public configuration, service configuration, Supabase client
construction, RPC wrapping, host construction or the default automatic handler.
Only synchronous manual-factory failures are observed, not import-time crashes
or request-time failures. Outer
`client_construction` and `manual_factory` labels are fallback boundaries; the
first nested failure wins. Categories are fixed `configuration` or `construction`
labels, **not exception names**. The reporter never reads the thrown value,
message, stack, properties or prototype, and never serializes configuration.
A failing log sink cannot replace the original failure or trigger a retry.

Only A's entrypoint factory installs this reporter. B and direct runtime callers
retain silent construction by default. Public failures remain503
`custody_unavailable`; diagnostics neither relax validation nor enable a host.

Run the isolated source tests with inert SDK/host dependencies:

```sh
node --experimental-vm-modules --test supabase/tests/integration/deployment-startup-diagnostics*.test.cjs supabase/tests/integration/deployment-global-compat.test.cjs
```

These checks use synthetic capabilities and in-memory requests, not real secrets,
RPC, network or financial code. They do not identify the v13 exception or prove
hosted compatibility. These source checks authorize no push, deployment, settings
change or new remote probe. Separate delivery authorizations and hosted results
were recorded in the historical recovery evidence named above.

## Supabase RPC transport boundary

The delivery entrypoint projects the real SDK response to its own `data` and
`error` value properties before passing it to the host. SDK `status`, `count`
and other transport metadata do not belong to the financial DTO envelope.
Missing, inherited or accessor-only payload properties are rejected without
invoking getters. The RPC receiver stays bound; the adapter adds no retry.

This changes neither the payload nor database error identity. Existing strict
DTO validation, wallet proofs, membership checks and exact 403/404 mappings
remain downstream. The automatic page retains its existing normalization.
No engine, SQL, dependency pin, credential or deadline changes are involved.

The focused regression uses the pinned real Supabase client with synthetic
PostgREST responses, including its actual metadata, through the delivery
entrypoint. Network, signing-secret and unintended RPC effects are forbidden.
This local correction is not deployment or activation evidence.

## Fixed automatic confirmation scope

`DEPLOYED_ORIGINAL_CONFIRMATION_POLICY` in `deployment-runtime.ts` pins the inclusive original Stellar confirmation lower bound to **2026-11-15T03:00:00Z** (`1794711600` Unix seconds), equivalent to 2026-11-15 00:00 in Chile continental time (UTC−03:00). This is the agreed absolute instant, not a moving “yesterday”. There is no new environment variable or secret and no HTTP override; the request remains exactly `{ "afterRequestId": null }` or a cursor UUID.

The automatic page checks the saved original after foreign-fence rejection and before providers, writes, status/reconcile, signing or submission, for new and existing full-gross/remainder candidates alike. Pre-cutoff pending, settled and partial-history recovery stays held without mutating saved state or clearing permanent fences. Enumeration and continuation still advance. Missing/malformed/inconsistent originals fail closed. The original confirmation+300 deadline and every initial/manual route remain unchanged. Reusable page consumers that omit this optional policy retain their legacy behavior; the selected deployment does not omit it.

Local tests use genuine timestamp-consistent fixtures with policy boundaries at original confirmation ±1 second, plus equality. The fixed deployment policy is asserted separately and manual status is compared with genuine core output in both lanes. This is local source proof, not activation, deployed-credential validation or live execution acceptance.

## Local evidence and outstanding checks

- RED against current preparation-only composition: `/issue`404 rather than400; donor route503 rather than retained404.
- Parent focused/regression run:41 tests passed, zero failures; proposed entrypoint graph compiled successfully. This covers invalid/stale/wrong-scope proofs, membership denial, config, all manual proof boundaries and disabled/malformed tick isolation.
- Three earlier typecheck failures remain recorded: test SDK seed type, host RPC type and test duplicate spread. None was counted as behavioral RED or suppressed with `--no-check`.
- Independent verification passed seven probes:45 exact v4 route/proof comparisons plus genuine preflight, attempt/outcome replay, manual forwarding/expiry, wrong-pool signer rejection and startup503. Parent adoption ran all seven with the four focused cases:11PASS, zero failures.
- Positive preflight starts from genuinely parsed populated history and an existing unsigned journal, completes empty pages, and creates the operating-credit receipt/fee commitment. It does not prove first-ever backfill or first-time sequence reservation. Manual ACK remains `unknown`, not inclusion.
- The historical snapshot differential (`supabase/tests/probes/deployment-live-parity.ts`) and `odd/evidence/d1-deployment-host-independent.md` are not included. The [portable positive regressions](../tests/unit/deployment-completion-regression.test.ts) are not a replacement for that differential. Existing automatic-engine proof was not rerun merely to refresh it.

## Historical delivery references (not included)

- The v4 differential depended on the public recovery artifact `supabase/.temp/d1-recording-live-v4-tzoej630/index.js`, SHA256 `5275452af36aa8e6990123d42bc7b2ec0ed4d996b07d1187bbaa0829dcf4b6df`. This distribution neither supplies it nor verifies parity against it.
- `odd/tasks/d1-recording-readiness.md` tracked the peer remainder handoff/web ownership, ordered migrations, recovery and a single reviewed backend. It is not a current runbook. Service enrollment, scheduler activation, existing-fund exposure and human rehearsal still require separate validated scope. No secret value belongs in this guide, browser, APK or delivery manifest.
