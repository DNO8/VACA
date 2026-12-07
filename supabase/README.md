# Supabase source: D1 custody and the vote contract

This tree integrates the CB backend source and retains main's D1 fixture coverage and
source-only vote contract. **Source integration is not deployment, migration compatibility,
or acceptance of issuance or refunds.** Do not use these checks as authorization to fund a
pool, apply migrations, activate services, or change client access.

- For CB's later runtime source, see the [automatic financial contract](docs/d1-automatic-financial-contract.md)
  and the [refund page's verification history and limits](docs/d1-refund-automatic-page.md#verification-history-and-remaining-proof).
  The historical `d1-refund-automatic-runtime-verification.md` report is not included.
  Its results and gaps do not verify this merge.
- For vote, see the [source-only integration](#vote-source-only-integration).
- For the earlier CB preparation protocol, see the [historical foundation](#historical-cb-preparation-foundation).

## Local checks without a SQL server

Run these synthetic checks from the repository root. The vote harness uses in-memory
replacements for the database, SDK and Horizon; the fixture-runtime unit checks path and
environment resolution without launching PostgreSQL.

```sh
node --test supabase/tests/config-boundary.test.cjs
node --test supabase/tests/publication-boundary.test.cjs
node --test supabase/tests/integration/fixture-runtime.test.cjs
node --test supabase/tests/fixture-paths.test.cjs
node --test supabase/tests/retained-schema-loader.test.cjs
node --test supabase/tests/vote-preflight.test.mjs supabase/tests/vote.test.mjs
```

The publication-boundary check exercises Git's ignore rules in a disposable repository:
backend fixtures and product documentation remain publishable, while local `.tooling/`
captures and private credential files remain excluded. It does not inspect credentials
or authorize deployment. Select publication paths explicitly; do not force-add ignored
execution archives.

Use the [isolated Deno workflow](#verify-offline-with-deno) for checks that load the SDKs.

## Main's isolated D1 fixtures and offline contracts

The database suites below describe separate local verification workflows, not tests run
by these service-free checks. Run them only when SQL fixture execution is separately
authorized, with an already provisioned isolated toolchain. Never apply migrations to a
live database, use a migration glob, or configure automatic deployment from these fixtures.

### Database preparation and the legacy allocation fence

Migrations `015_d1_testnet_custody.sql` and `023_d1_legacy_allocation_guard.sql`
form this fixture unit, not a deployable migration history. The fixture excludes
`019`–`022` and `024`–`032` even when those files are present in the source tree. A
preparation receipt records local allocation, not proof of payment, pool readiness or
authority to issue.

```sh
D1_TOOL_ROOT=/home/danilo/.local/share/vaca-d1-toolchain node supabase/tests/integration/preparation-database.test.cjs
```

The database suite bootstraps its own `/tmp` cluster as `postgres` on an ephemeral
`127.0.0.1` port through `run-isolated.cjs`, without inherited PostgreSQL settings or
Unix sockets. It creates synthetic roles, a wallet/incident fixture and their
public-only account IDs; the fixture `service_role` models Supabase's RLS bypass
but still needs the SQL grants. It applies these exact paths, in order:

1. `tests/fixtures/retained-014.sql` and `tests/fixtures/retained-20261011060218.sql` —
   decoded reservation and allocation statements from historical source
   `ff89be528f0ce61474b132cfec59f65ba164297e`, with no other retained metadata or migrations.
2. `migrations/015_d1_testnet_custody.sql`, then synthetic pool activation.
3. `migrations/023_d1_legacy_allocation_guard.sql`, with the original function-body
   hashes and metadata checks intact.

The suite seeds historical allocation before `015`, compares stored accounting
rows and counters around rejects, and waits for real lock contention before
releasing transactions. It stops PostgreSQL, checks status/PID and removes scratch
in teardown. No signing keys, ledger or remote services are involved.

To reproduce the test-first negative controls in the same disposable setup, prefix
only the database command with `D1_FIXTURE_PHASE=before-015` (missing activation RPC)
or `D1_FIXTURE_PHASE=before-023` (unfenced legacy allocation succeeds). These modes
intentionally exit nonzero; leave the variable unset for the full suite.

### Local issuance journals and sequence ownership

Migrations `016`, `017` and `018` add issuance intents, reserved sequences and an
unsigned-transaction journal. `033` backfills permanent sequence ownership from
existing reservations and adds active-owner lookup. A reservation remains owned
after expiry; expiry does not authorize reusing it for a competing request.
Current-admin checks also apply to replay, including loading already saved bytes.

The journal treats XDR bytes and hashes as opaque stored evidence. Saving them is
not XDR validation, a ledger observation, or authority to sign, submit or release
funds. RPC access is restricted to `service_role`, with RLS and no direct table
grants to non-owner roles. This fixture does not verify HTTP runtime wiring.

Run both suites with the same installed isolated toolchain:

```sh
D1_TOOL_ROOT=/home/danilo/.local/share/vaca-d1-toolchain node supabase/tests/integration/issuance-journal-database.test.cjs
D1_TOOL_ROOT=/home/danilo/.local/share/vaca-d1-toolchain node supabase/tests/integration/issuance-sequence-ownership.test.cjs
```

Each suite creates and cleans up its own synthetic local cluster as described above.
The explicit load order is retained `014`/`20261011060218` → `015` → `016` → `017`
→ `018` → `023`. The ownership suite seeds real reservations and unsigned receipts,
including an expired owner, **before applying `033`**. No migration glob, `019`,
`027`–`032`, or substitute financial tables are used.

The tests check replay, exact rejection codes/messages and unchanged rows/counters,
both first-owner orderings, expiry during an observed lock wait, and committed
admin revocation blocking reservation and saved-byte replay. They also compare
all stored pre-upgrade rows, exact table/RPC permissions, and the existing validated
`018` foreign key and backing index before and after `033`; new journal inserts
must still work. This does not prove compatibility with later financial FKs.

For test-first negative controls, prefix the journal command with
`D1_JOURNAL_PHASE=before-016`, `before-017`, or `before-018`, or prefix the ownership
command with `D1_OWNERSHIP_PHASE=before-033`. Each intentionally fails on a missing
public RPC; the last control runs against populated `017`/`018` state. Leave these
variables unset for passing verification.

### Plan new unsigned XDR

[`planIssuance(prepared, context)`](functions/d1-custody/issuance-plan.ts) builds unsigned
Stellar Testnet XDR. Its caller supplies a trusted, successfully persisted `Preparation`,
not untrusted HTTP input. The [`Preparation` and `VerifiedPayment` types](functions/d1-custody/preparation-types.ts)
are independent of the HTTP runtime. The context supplies the exact Testnet passphrase,
a public pool account, its current sequence as a decimal string, a total fee as a decimal
string (100–4294967295 stroops), and the current time as whole Unix seconds.

The result contains only `unsignedXdr`, with one `createClaimableBalance` operation.
The planner preserves the verified asset identity and checks amounts in integer stroops.
The beneficiary can claim strictly before the persisted deadline (payment confirmation
plus 300 seconds); the pool can claim at or after that same deadline. Transaction time
bounds are `[now, deadline - 1]`, inclusive. The planner does not mutate its inputs.
Invalid inputs throw `invalid_issuance_plan`; an otherwise valid request at or after
its deadline throws `issuance_window_exhausted`.

### Validate saved unsigned XDR

[`validateUnsignedTransaction(input)`](functions/d1-custody/unsigned-transaction.ts)
validates saved evidence against the trusted persisted preparation, Testnet passphrase,
pool account, observed sequence, reserved transaction sequence, and expected lowercase
transaction hash. It requires bounded, canonical Base64 and an ordinary unsigned
transaction. Using the envelope's historical minimum time and fee, it calls the planner
and requires an exact XDR byte match before checking the hash. This rejects modified
operations or preconditions even when the supplied hash matches the modified envelope.

It returns only `{ unsignedXdr, transactionHash }` and throws
`invalid_unsigned_transaction` for invalid evidence. Validation does not mutate its
inputs, read the current clock, or reset the deadline. Success on expired evidence
means the saved bytes match the historical plan, not that the transaction can be used now.

Neither module imports an endpoint, verifies a receipt, reserves a sequence, signs or
submits a transaction, or performs any database or network operation. Building or
validating XDR does not check ledger readiness or grant authority to sign or submit.
The pool's complementary claimant is not a donor refund.

### Parse discovery evidence offline

[`parseDiscoveredOperation(input)`](functions/d1-custody/discovery.ts) checks supplied
Testnet operation and transaction observations against the envelope XDR and a trusted
closed-ledger anchor. It binds the operation paging token to the transaction position
and classifies consistent evidence as an incoming payment, outgoing payment, pool
account creation, or quarantined operation. Invalid evidence throws
`invalid_discovered_operation`.

The parser makes no live calls and writes no records. A successful parse checks
consistency; it does not prove ledger execution, coverage, or readiness, and does not
grant permission to fund or issue. Any caller must establish ledger coverage separately.

### Parse included-transaction evidence offline

[`parseIncludedTransaction(input)`](functions/d1-custody/transaction-observation.ts)
checks supplied Testnet transaction observations and XDR against a closed-ledger
anchor. Only `txSuccess` and `txFailed` represent included transactions; other result
codes are rejected. It binds the actual charged fee separately from the fee bid,
sequence, paging token and operation outcomes without mutating the supplied input.

Invalid or contradictory evidence throws the shared
[`CustodyError`](functions/d1-custody/custody-error.ts) with code and message
`transaction_observation_unavailable` and status `503`. No HTTP handler is imported.
The parser checks consistency only: it does not verify signatures or consensus,
query a ledger, submit a transaction, or authorize financial execution.

### Read indexer evidence through the adapter

[`HorizonDiscoverySource`](functions/d1-custody/discovery-source.ts) accepts an injected
fetcher. Its five read-only methods return supplied-indexer evidence, not database
writes or financial authority:

| Method | Evidence returned |
| --- | --- |
| `readPage` | Income-operation page; only an empty page completes the scan. |
| `readAccountAtCheckpoint` | Pool configuration consistent with the saved checkpoint and final head. |
| `readOperationAtCheckpoint` | One pinned operation, with the head rechecked after operation and transaction lookups. |
| `readTransactionPageAtCheckpoint` | Included success/failure history using a separate transaction cursor. |
| `readClaimableBalance` | Positive `current_indexer_observation` / `present` with matching mapping and predicates. |

Requests use the fixed Testnet Horizon origin, GET, rejected redirects and omitted
credentials. Responses must be non-redirected HTTP 200 with a body. The 1 MiB body
cap and 10-second fetch-plus-body deadline apply **per request**, not to a whole page.
On a stalled body, cancellation is requested without waiting for cancellation to
finish. Upstream failures become the shared `CustodyError` with status `503` and
code/message `dependency_unavailable`, without upstream details or partial results.

`readPage` pins its anchor at the start and does not recheck the head at the end;
callers must keep its context stable across awaits. The other checkpoint methods'
explicit snapshot checks are not a promise of caller-mutation protection for it.
Current indexer presence or absence does not establish consensus, claimant,
disposition, durable readiness, or permission to sign, submit, fund or refund.

All adapter tests inject fake fetchers and synthetic in-memory fixtures. They need
no live network, database or credentials. The separate boundary suite covers the
pinned-operation and claimable-presence methods plus transport failures and stalled
fetch/body handling. The three real-deadline tests make the full suite take over
30 seconds; keep the isolated runner's existing 120-second limit unchanged.

## Verify offline with Deno

Use the already populated, frozen cache. Missing dependencies are a verification
blocker, not a reason to fetch packages or regenerate `deno.lock`.

| Task | Scope |
| --- | --- |
| `check` | All D1 custody TypeScript and D1 unit test files, including main's offline modules and tests. |
| `check:vote` | Only `vaquita-vote/index.ts` and `_shared/d2-integrity.ts`. |
| `test:unit` | D1 unit tests with network denied and no environment grant. |

No task grants environment access. For the full SDK-backed unit suite, use the direct
command below through the **pre-existing sanitized runner**: the SDK's `debug`
dependency enumerates environment variables at import time. Do not add `--allow-env`
to a task or run the env-enabled command against your ambient shell environment. The
Linux launcher denies runtime network access; cached-only resolution also prevents
package downloads. Its working directory differs, so pass absolute paths.

From the repository root, with `D1_TOOL_ROOT` set to the existing absolute tool directory:

```sh
runner="${D1_TOOL_ROOT:?Set the absolute isolated tool directory}/run-isolated.cjs"
backend="$PWD/supabase"
node "$runner" deno check --cached-only --no-remote --deny-import \
  --config="$backend/deno.json" --lock="$backend/deno.lock" --frozen \
  "$backend"/functions/d1-custody/*.ts "$backend"/tests/unit/*.ts
node "$runner" deno check --cached-only --no-remote --deny-import \
  --config="$backend/deno.json" --lock="$backend/deno.lock" --frozen \
  "$backend/functions/vaquita-vote/index.ts" "$backend/functions/_shared/d2-integrity.ts"
node "$runner" deno test --cached-only --no-remote --deny-import --allow-env \
  --config="$backend/deno.json" --lock="$backend/deno.lock" --frozen "$backend/tests/unit"
```

For a focused test, replace `"$backend/tests/unit"` with the absolute path of the
selected unit test. These commands do not require real credentials or live services.

The automatic issuance RPC facade routes `d1_load_automatic_successor_evidence`
directly to migration 070's standalone function, not through dispatcher 065.
It accepts exactly `p_actor`, `p_namespace`, `p_pool`, and `p_request_id` as own,
enumerable string data fields matching the captured service scope. Malformed
arguments return `22023`; a scope mismatch returns `42501`, both before transport.
Existing dispatcher operations, SQL authorization, backend errors and transport
rejections remain unchanged. The focused adapter regressions are in
`tests/unit/automatic-issuance-rpc.test.ts`; they require no live database or funds.

## Vote source-only integration

The separate `vaquita-vote` handler and `_shared/d2-integrity.ts` preserve source
from `efe4ec420549cded652cb4e13e55ab0eb8a0b0ef` and its inherited vote policy.
See [the vote contract and limitations](docs/vote-age-preflight.md) before using it.
This is not a D2 database bootstrap or a deployment-ready backend history.
No feed, ACL migration, Android flow, signing or operational activation is included.

Use the [vote-only Node fixtures](#local-checks-without-a-sql-server) or the two
explicit `check:vote` inputs in the [isolated Deno workflow](#verify-offline-with-deno).
Neither check requires the D1 runtime.

The vote handler imports both pinned SDKs. Its `@ts-nocheck` and the Node harness's
import replacement limit type/runtime evidence: these checks do not prove real
SDK requests, gateway JWT behavior, effective DB/RPC permissions, atomic writes,
Horizon history, wallet interaction or deployed acceptance. The inherited POST
can persist a vote before a failed counter update; this source unit does not fix
that behavior. Do not deploy or replay historical migrations from these checks.

## Historical CB preparation foundation

This section records the original local preparation contracts and their verification
limits. It was a **new implementation based on recovered contracts**, not recovered
original backend source. References to unimplemented capabilities below describe that
early slice, not the full CB source now in the tree. They are not evidence of current
routing, live ledger or database state, deployment, or a merge-time test result.

### Original local HTTP scope

`GET /functions/v1/d1-custody/config` preserves the existing public response with exactly `network: "TESTNET"`, `pool_public_key` and `donation_ttl_seconds: 300`. It exposes no signing material.

`POST /functions/v1/d1-custody/prepare` verifies an admin wallet signature, loads a single successful Testnet payment and its successful transaction, then invokes `d1_prepare` once. That RPC checks current `admin_wallets` membership and atomically calls the **unchanged** recovered `reserve_release_request` and `allocate_donation_to_release_request` contracts. Allocation is not issuance, payment or refund.

### Wire contract, revision 1

The JSON object has exactly these fields:

| Field | Value |
|---|---|
| `version` | Integer `1` |
| `network` | `"TESTNET"` |
| `pool` | Configured new pool's G public key |
| `action` | `"prepare"` |
| `request_id` | Lowercase UUID, immutable reservation identity |
| `timestamp` | Integer Unix seconds, inclusive ±60 seconds |
| `wallet` | Signing admin's G public key |
| `payload` | Exact object below |
| `signature` | Base64, 64-byte Ed25519 signature |

Payload fields are exactly `amount`, `beneficiary`, `incident_id`, `operation_id`, `transaction_hash`. `amount` is the requested allocation with exactly seven decimal places, not a declaration of the payment amount. `beneficiary` must match the existing incident through the recovered reservation RPC. IDs retain the recovered validators' formats. Unknown envelope/payload fields are rejected, including destinations, signed XDR, URLs and claimed payment facts.

Signing uses UTF-8 canonical JSON of the envelope **without `signature`**: recursively sort object keys lexicographically, preserve string contents, no whitespace. Sign the SDK SHA-256 of `Stellar Signed Message:\n` followed by that JSON using SDK Ed25519. The bound message includes network, pool, action, request ID, timestamp, wallet and every payload field. No custom cryptography is used. Signature validity alone does not grant admin membership.

#### Donation binding

The original D1 preparation contract used `Memo.hash(SHA256(UTF8("vaca.d1.donation.v1\n" + fullIncidentId)))`. `\n` means one LF byte. Hash the exact full incident identifier, without trimming, truncation or normalization. The donor transaction must contain exactly one ordinary payment operation. Native and issued assets are supported; muxed and path payments, multi-operation transactions and unknown outcomes fail closed in this foundation.

Horizon HTTP targets are fixed to `https://horizon-testnet.stellar.org`. Redirects are forbidden. The backend derives payment identity, donor, destination, asset, amount, success, ledger and confirmation time from operation/transaction evidence. Neither body fields nor the legacy `vq:<first8>` memo are accepted as payment proof. The old helpers/endpoints are untouched.

The reservation deadline is **on-chain payment confirmation +300 seconds**, represented as whole-second UTC. A newly prepared request at that cutoff is rejected by the existing RPC. Exact stored replays remain readable after expiry; they never authorize signing. Money uses integer stroops/SQL numeric, not floating-point aggregation.

#### Responses and errors

Success returns the stored immutable receipt:

```json
{
  "revision": 1,
  "state": "allocated",
  "request_id": "<uuid>",
  "allocation": "<unchanged allocation RPC JSON object>"
}
```

`allocation` is an object in actual responses, containing the existing reservation/payment/allocation receipt. No extra mutable aggregate counter or secret is returned. Same UUID + identical preparation input returns the same receipt; conflicting input returns `409` without changing the reservation, allocation or capacity. A retry after an unknown SQL response must reuse the same request identity and immutable payload; the transport timestamp/signature may be refreshed.

Errors are JSON `{ "error": "<code>" }`, with no raw exception diagnostics:

| HTTP | Codes |
|---|---|
| 400 | `invalid_request` |
| 401 | `stale_request`, `invalid_signature` |
| 403 | `unauthorized_admin_wallet` |
| 404 | `not_found` (including unimplemented issuance/sweep routes) |
| 409 | `idempotency_conflict`, `donation_binding_conflict`, `donation_payment_conflict`, `historical_request`, `historical_payment` |
| 410 | `deadline_expired` |
| 422 | `unsupported_payment`, `payment_mismatch`, `payment_binding_mismatch`, `payment_before_activation`, `pool_not_activated`, `donation_capacity_exceeded`, `donation_request_mismatch`, `beneficiary_mismatch`, `incident_not_promoted`, `invalid_preparation`, `invalid_release_request`, `invalid_donation_payment` |
| 503 | `not_ready`, `ledger_unavailable`, `serialization_failure`, `dependency_unavailable` |

SQL `40001` is propagated as `503 serialization_failure`, never retried internally. Preparation recognizes named SQL errors only when their message is a string: malformed arrays/objects cannot select a known status and otherwise become `503 dependency_unavailable` without raw diagnostics. Existing `40001` precedence and valid string error mappings are unchanged. Each explicit preparation invocation makes one RPC call; no automatic retry or compensation is performed. Horizon 404, timeout and unavailable outcomes are not evidence that money can be paid again. Errors and receipts do not prove ledger issuance.

### Pure unsigned issuance planner (not an endpoint)

`functions/d1-custody/issuance-plan.ts` exports `planIssuance(prepared, context)`.
The caller must supply the existing immutable `Preparation` loaded after successful
persistence, not untrusted HTTP input; the planner does not authenticate or load a receipt.
`context` contains the exact SDK Testnet `networkPassphrase`, configured public `pool`,
current decimal-string `sequence`, decimal-string stroop `fee` (100–4294967295), and
explicit whole Unix-second `now`. There are no secret keys, environment reads, clock
reads, network calls, signing, broadcasting, or new HTTP commands.

It returns only `{ unsignedXdr }`: one `createClaimableBalance` operation for the
prepared allocation, with the beneficiary eligible strictly before the immutable
payment-confirmation-plus-300-second deadline, and the pool eligible not-before that
same deadline. Native and already-supported issued assets retain their verified identity;
amounts are checked using integer stroops, never rounded. Transaction time bounds are
`[now, deadline - 1]` in seconds, so creation at the claim cutoff is forbidden. At or
after the deadline it throws `issuance_window_exhausted`; unsupported shapes/bindings
throw `invalid_issuance_plan`. Inputs are not mutated; no fee, reserve, trustline or
ledger-success claim is made by producing XDR.

This is **not a durable issuance intent or idempotent submission**. It neither reserves
a source sequence nor reconciles outcomes, and is deliberately not wired into the
handler. Pool recovery is **not a refund to the donor**: the original donor mapping
remains in preparation for a future controlled refund path. Historical funds remain
out of scope; do not fund this incomplete foundation.

### Private issuance-request intent (not signing authority)

`016_d1_issuance_intents.sql` adds
`d1_register_issuance_intent(p_request_id UUID, p_authorized_by TEXT)`.
Only `service_role` can execute this trusted backend RPC. It does **not** verify
wallet signatures: a supplied admin public key is not public-wallet authentication.
`CustodyDatabase.registerIssuanceIntent` calls this RPC; there is no HTTP route.

The request UUID must already identify a persisted D1 preparation. Unknown,
historical and non-D1 reservations all fail with `d1_preparation_not_found`;
none can be adopted. Null IDs or invalid admin keys fail with `invalid_issuance_intent`.
Current admin membership is checked under a share lock on every invocation,
including replay; removal produces `unauthorized_admin_wallet`. Locks follow
015's admin → pool → preparation/intent order, deriving the namespace/pool from
stored preparation, not caller assertions.

The immutable receipt has `kind: "d1_issuance_request_intent"`, `revision: 1`,
`request_id`, `namespace`, `network: "TESTNET"`, `pool`, `preparation_input`
(the persisted verified input) and `preparation` (the saved allocation receipt).
Testnet is the existing 015 invariant, not a network argument. Destination,
issuer/asset, amount, donor, payment confirmation, ledger, memo binding and deadline
come exclusively from persisted preparation. No arbitrary payload, second UUID,
fee, sequence or XDR argument exists. No new reservation, allocation, capacity
counter or fund movement occurs. The private RLS table has no direct API-role
access, including service-role reads or mutations; only this empty-search-path
SECURITY DEFINER registration RPC exposes its receipt.

First registration requires database time strictly before the immutable deadline;
otherwise it fails with `deadline_expired`. Concurrent calls create exactly one
row and return identical receipts. Exact existing replay remains readable after
expiry, but is evidence only, **never authority to sign**. Registration itself
provides no mutable state machine, source-sequence ownership, envelope storage
or ledger-idempotency claim. Request-intent registration is a prerequisite for future planning/signing
integration. The local coordinator connects it to the planner, but not the handler.

The team must cover Testnet fees and claimable-balance reserves from a separately
funded operational balance, without reducing donations/refunds or consuming
excluded historical funds. This slice configures no account, key, funding or
ledger checks; it does not prove that the operational balance exists.

### Private exclusive issuance sequence ownership

`017_d1_issuance_sequences.sql` adds the service-role-only trusted backend RPC
`d1_reserve_issuance_sequence(p_request_id UUID, p_authorized_by TEXT,
p_observed_account_sequence TEXT)`. There is no HTTP route. The observation must
come from a trusted backend, never public wallet input. SQL does **not** verify
Horizon consensus or actual account state. No source, network, economic payload,
fee, destination or signed bytes can be supplied. Current admin membership is
share-locked even on replay; namespace, pool and immutable intent/preparation
come from persisted records in admin → pool → preparation/intent → sequence order.

Sequence text must be canonical nonnegative decimal (`0` or nonzero-leading
digits), at most `9223372036854775806`, matching the planner's current-sequence
bounds. Exact integer arithmetic leaves room for the next transaction sequence,
up to `9223372036854775807`; whitespace, signs, leading zeros, fractions, exponents,
null and overflow fail with `invalid_issuance_sequence`. Missing/non-D1 preparation
fails with `d1_preparation_not_found`; missing intent with
`d1_issuance_intent_not_found`; revoked admins with `unauthorized_admin_wallet`.

The private RLS table denies all direct API-role reads/DML, including service_role.
Its immutable receipt has `kind: "d1_issuance_sequence_reservation"`, `revision: 1`,
`request_id`, `namespace`, `network: "TESTNET"`, stored `pool`, decimal-text
`observed_account_sequence` and `transaction_sequence`, and the original `intent`.
It permits one exclusive owner per stored pool and one reservation per request.
Exact request + observed sequence replay returns the original receipt even after
expiry, **as evidence only**; a different observation conflicts with
`issuance_sequence_conflict`. First acquisition checks database time after lock
waits and fails with `deadline_expired` at/after the immutable payment deadline.
Another live request for an owned source fails with `issuance_source_busy`, even
when the owner's deadline has passed. Different stored pools remain independent.

There is **no TTL, release, deletion, reassignment or automatic sequence advancement**.
Unknown outcomes never free ownership. This deliberately blocks later requests
for that pool until future verified reconciliation (not implemented here).
No allocation, fee/reserve counter or original intent changes. This is not ledger
idempotency or operational readiness: the local coordinator remains disconnected from the handler;
there are no Horizon reads, signed envelopes, signing, broadcasts or refunds in
this slice. Separate operational funding remains a policy, not an account or
funding proof.

### Private unsigned-byte journal (not Stellar validation)

`018_d1_unsigned_transactions.sql` adds two trusted backend, service-role-only RPCs:
`d1_load_unsigned_transaction(p_request_id UUID, p_authorized_by TEXT)` and
`d1_save_unsigned_transaction(p_request_id UUID, p_authorized_by TEXT,
p_unsigned_xdr TEXT, p_transaction_hash TEXT)`. The local coordinator uses both
through `CustodyDatabase`; there is no HTTP route. A supplied admin key is not wallet authentication.
Both check current admin membership even on expired replay. Locks follow
admin → stored pool → preparation/intent → sequence → journal. The private RLS
table denies direct reads/DML to every API role, including service_role.

Lookup returns `{kind: "d1_unsigned_transaction_lookup", revision: 1, request_id,
namespace, network: "TESTNET", pool, reservation, transaction}`. Missing owned
reservation or journal is explicit JSON null; lookup never registers an intent or
allocates a sequence. Unknown/historical/non-D1 IDs cannot be adopted. Saved
reservation is the exact 017 receipt, so a future deliberate retry can recover
without a fresh account observation. Nothing retries or advances automatically.

Save requires that request's stored exclusive reservation. Its immutable receipt
has `kind: "d1_unsigned_transaction_journal"`, `revision: 1`, `request_id`,
`namespace`, `network: "TESTNET"`, `pool`, persisted preparation `deadline`, stored
`transaction_sequence`, exact `reservation`, `unsigned_xdr`, `transaction_hash`.
First save checks database time strictly before the deadline **after all lock
waits**. Exact bytes + hash replay returns the original receipt even after expiry,
as evidence only. Different bytes or hash conflicts; concurrent identical saves
return one receipt/row, competing bytes have one winner. No overwrite, deletion,
TTL, release, additional allocation or fee/donation counter exists.

SQL stores **opaque strings**, not verified Stellar transactions. Base64 must be
canonical, nonempty, whitespace-free and at most 65,536 ASCII characters (49,152
decoded bytes); encoder-inserted PostgreSQL line breaks are removed only during
canonicality checking, never from input. Hash must be exactly 64 lowercase hex
characters. SQL does not decode XDR semantics, verify signatures, or prove that
hash matches bytes. Tests intentionally use fictional non-Stellar bytes. A separate
SDK validator below checks these semantics locally; the coordinator requires it on
both saved replay and first-save responses.
SQL errors: `invalid_unsigned_transaction`, `d1_preparation_not_found`,
`d1_issuance_sequence_not_found`, `deadline_expired` use 22023;
`unauthorized_admin_wallet` uses 42501; `unsigned_transaction_conflict` uses 23505
(adapter mapping to 409, not an implemented HTTP response). This is not
account consensus, operational funding proof, signing readiness or full D1.
The separate team-funded Testnet fee/reserve policy remains unchanged.

### Saved unsigned transaction validator (historical evidence only)

`functions/d1-custody/unsigned-transaction.ts` exports
`validateUnsignedTransaction(input)`. Its readonly `UnsignedTransactionInput` contains
`prepared` (trusted persisted `Preparation`), configured `networkPassphrase` (SDK
Testnet only) and `pool`, reserved `observedSequence` and `transactionSequence`,
original saved `unsignedXdr`, and mandatory `expectedTransactionHash`.
It returns readonly `{ unsignedXdr, transactionHash }`, preserving the **original
exact string**, not replacing or normalizing saved bytes. All invalid runtime
inputs throw `Error("invalid_unsigned_transaction")`, without SDK diagnostics.

The helper bounds canonical Base64 to 65,536 characters before decoding, requires
64 lowercase hex hash characters, and accepts only an ordinary v1 unsigned Stellar
transaction with zero signatures and exact source/reserved-next sequence. Sequence
comparison uses exact integers, including values above JavaScript's safe range.
It reconstructs the known planner form using the **decoded historical minTime and
fee**, never a fresh clock: minTime must be a safe whole second from confirmation
through deadline−1, maxTime exactly deadline−1, with the original confirmation+300
deadline. Reusing `planIssuance` preserves its monetary/asset and complementary
beneficiary/pool predicates. Exact XDR equality rejects extra operations, operation
sources, memos, advanced preconditions/signer requirements, legacy/fee-bump envelopes
and canonical differences. The SDK Testnet transaction hash must match the supplied
hash; there is no optional-hash bypass. Future first-save code may compute the SDK
hash and then invoke this helper; saved artifacts must supply their stored hash.

This is **historical reconstruction, not a new plan or signing authority**. Valid
saved evidence can be checked after expiry without resetting TTL or reading current
time. The helper has no database, network, environment, key loading, signing or
submission effects and does not label anything ready or funded. SQL remains opaque
storage; the coordinator connects journal load/save and this validator without
signing or submission. Separate operational fee/reserve funding and donor-refund obligations
remain unchanged and unproven.

### Trusted local coordinator (not an endpoint)

`createIssuanceCoordinator(configuration)` in `issuance-coordinator.ts` returns
`(requestId, authenticatedAdmin) => Promise<{ unsignedXdr, reservation }>`. This is an
**already-authenticated backend identity boundary**, not wallet authentication: never
expose it by accepting an arbitrary admin public key from a client. SQL rechecks
current membership on every journal/intent/sequence RPC, including expired lookup.
The two arguments contain no economic payload,
preparation, network, sequence, fee, destination or XDR.

Configuration supplies only the public pool, existing `CustodyDatabase`, trusted
`observeAccount(pool)` returning `{ network: "TESTNET", pool, sequence }`, and
`now()`/`fee()` providers. No account adapter, Horizon call, environment read,
entrypoint wiring or second accounting/client implementation is added.
Dependency injection is **not Horizon consensus, freshness or funding proof**.

**Every invocation loads the 018 journal first**, validating lookup identity,
namespace, Testnet/configured pool, runtime shapes and nested reservation/intent
bindings before any external observation. A prepared request with both reservation
and transaction null is valid; a journal without its reservation is invalid.

| Persisted state | Local flow |
|---|---|
| Saved journal | Validate the complete immutable journal, exact reservation/intent/deadline/next-sequence bindings, actual SDK XDR and mandatory stored Testnet hash. Return original saved bytes and reservation only. No registration, observation, reservation, fresh planning, clock, fee or save call. Expired evidence remains readable without TTL reset. |
| Reservation only | Reuse its original observed/next sequence and nested persisted intent. Read clock, reject expiry before reading fee or saving; otherwise plan and save once. Never observe or reserve again. |
| Neither | Register and validate stored intent; observe configured Testnet pool; reserve and validate exact observed/next sequence and structurally equal nested intent; read clock/fee, then plan and save once. |

Only the reservation's persisted preparation reaches the planner. The SDK receives
its **observed** sequence and increments once. Before first save, the coordinator
computes the SDK Testnet hash and invokes the existing unsigned validator. Success
requires an awaited durable save and full validation of its returned journal,
including exact equality with proposed bytes/hash. No provisional plan escapes.
Returned artifacts are historical unsigned evidence, **not authority to sign** or
proof of account freshness, operational funding, issuance or ledger success.

Local failures throw existing `CustodyError` with exact code/status:
`invalid_issuance_intent`/422 for invalid arguments; `unauthorized_admin_wallet`/403;
`issuance_sequence_conflict`, `issuance_source_busy` or `unsigned_transaction_conflict`/409;
`deadline_expired`/410; journal-only `invalid_unsigned_transaction`,
`d1_preparation_not_found` or `d1_issuance_sequence_not_found`/400;
`invalid_issuance_sequence`, `d1_preparation_not_found` or
`d1_issuance_intent_not_found`/422. SQL `40001` becomes
`serialization_failure`/503. Malformed receipts/bindings, unknown SQL/transport and
provider failures become `dependency_unavailable`/503 without diagnostics.
Planner failures are `invalid_issuance_plan`/422 or
`issuance_window_exhausted`/410. These are local errors, not a new HTTP contract.

There are no automatic retries, releases, deletes or compensating calls on failure.
An unknown reservation or save response may already have committed. Unknown save
returns 503 after exactly one attempt, without success, readback or automatic retry.
A later explicit invocation loads committed exact bytes without fresh providers,
or recovers the original owned reservation. Competing different plans have one
winner; conflicting bytes/hash return 409 and never overwrite. Expiry never frees
ownership. Legacy preparation and registration/reservation error mappings remain
unchanged; journal errors are method-scoped.

Signing, durable signed envelopes, submission/reconciliation, operational fee/reserve
funding checks, discovery and original-donor refunds remain future work. Earlier
PostgreSQL evidence is not new proof of this coordinator; its tests use a fake RPC
transport with the real adapter and offline SDK-decoded XDR. No SQL changed in this
integration unit; local model concurrency is not a new SQL concurrency proof.

### Private discovery journal — T1a only, not verified donations

`019_d1_discovery.sql` adds trusted-backend, service-role-only RPCs (no HTTP route):
`d1_load_discovery_checkpoint(p_namespace UUID, p_authorized_by TEXT)` and
`d1_record_discovery_page(p_namespace UUID, p_authorized_by TEXT, p_page JSONB)`.
A supplied admin key is **not authentication**. Every lookup/save/replay checks
current admin membership; namespace must identify an existing 015 pool. Network
is always `TESTNET`, pool comes from that row, never caller assertions. Locks follow
admin → pool → checkpoint → operation; the pool serializes absent rows and all pages.

The exact page type for the later **trusted Horizon parser**, not public clients:

```typescript
type DiscoveryRecord = {
  paging_token: string; ledger: number; transaction_hash: string;
  operation_id: string; operation: Record<string, unknown>;
};
type DiscoveryPage = {
  revision: 1; from_cursor: string; to_cursor: string;
  through_ledger: number; ledger_hash: string; closed_at: number;
  records: DiscoveryRecord[];
};
```

No missing/null/unknown outer or record fields. Cursor/token/operation IDs are
canonical decimal uint64 strings (no signs, whitespace, leading zeros or exponent);
IDs/tokens are positive, initial cursor is `"0"`. Tokens strictly increase above
`from_cursor`; `to_cursor` equals the last token, or `from_cursor` for empty pages.
Arithmetic is exact SQL numeric, including `18446744073709551615`, without increment
or overflow. Ledger numbers are whole uint32 (0–4294967295), record ledger ≤
`through_ledger`; `closed_at` is whole Unix UTC seconds 0–253402300799 (year 9999).
Hashes are exactly 64 lowercase hex characters. This is a bounded projection of
Horizon paging/ledger identifiers, not a claim that arbitrary SQL input came from Horizon.
Maximum 200 records, 16,384 UTF-8 bytes per opaque operation object, 1,048,576
bytes per page, measured using PostgreSQL JSONB text serialization. JSONB retains
canonical JSON values, not original HTTP whitespace/key order/duplicate keys.

Lookup returns `{kind: "d1_discovery_checkpoint_lookup", revision: 1, namespace,
network: "TESTNET", pool, checkpoint}`; checkpoint is null initially, otherwise
`{cursor, through_ledger, ledger_hash, closed_at}`. Lookup never creates rows and
never loads an unbounded record history. Full original records are retained privately
for a later paginated refund/discovery API, which is **not implemented here**.
Save returns the immutable receipt `{kind: "d1_discovery_page", revision: 1,
namespace, network: "TESTNET", pool, from_cursor, to_cursor, checkpoint_ledger,
checkpoint_hash, page_count, record_count}`. `page_count` is cumulative committed
pages, `record_count` is this page's length. Exact page snapshot and receipt persist.

Identity is `(namespace, from_cursor, through_ledger, ledger_hash)`; exact replay
returns its original receipt without rewinding a newer checkpoint. Changed replay,
stale cursor CAS, ledger/time rewind, inconsistent hash/time for the same ledger,
or duplicate token/transaction-operation identity conflicts. Several later empty
pages can advance ledger/hash independently of cursor. New records and checkpoint
commit atomically; concurrent identical pages return one receipt, competing pages
have one winner. Rejections leave all state/counters unchanged. Private RLS tables
deny direct API-role reads/DML, including service_role; RPCs use empty search paths.
SQL errors: `invalid_discovery_page` and absent-pool `pool_not_activated` use 22023;
`discovery_conflict` uses 23505; revoked/nonmember admin uses 42501
`unauthorized_admin_wallet`. Normal PostgreSQL serialization errors remain 40001.
No automatic retry, release or compensation on unknown outcomes.

**Opaque observations are not donor/funding truth.** Outgoing and unsupported raw
operations are retained too. The pure T1b parser below checks decoded-operation
consistency; the ingestion runtime must still fetch trusted server facts and
establish network/account/history coverage before treating observations as verified
liabilities or funding. Neither activation `first_ledger`, an empty journal,
nor a direct page call proves complete history or readiness. No allocation,
legacy counter, sequence ownership, reserve/release, fee budget, signer, deployment
or refund is changed. T1 and full D1 remain incomplete (S1–S6); separate team-funded
fees/reserves and original-donor refund policy remain obligations, not evidence.

### Pure discovery parser — T1b, not chain execution proof

`functions/d1-custody/discovery.ts` exports `parseDiscoveredOperation(input)`.
Input contains the configured G-address `pool`, a trusted closed-ledger `anchor`
(`sequence`, `closedAt` in whole Unix seconds), and the raw Horizon `operation`
and `transaction` objects. Both Horizon paging tokens are required strings. The
operation TOID must match the transaction TOID plus its one-based operation index,
with matching positive ledger and transaction positions; uint64 parsing is exact.

The parser decodes a canonical ordinary v1 envelope using the pinned Testnet SDK,
checks its hash, operation count/index, sources, timestamps and successful DTO
flags, and cross-checks payment or account-creation details against decoded XDR.
It returns the five-field `DiscoveryRecord` consumed by 019. Its `operation`
contains a classification, SDK type/source/confirmation time, decoded memo, and
original raw operation/transaction objects. Incoming payments retain the full
exact amount, asset and original source donor even for multi-operation transactions,
missing/wrong incident memos and payments with no preparation. Outgoing/self
payments and account creation are distinct; other operations are quarantined,
not silently dropped or counted as operational credit.

Malformed/inconsistent input, unsafe muxed identities, fee-bump/legacy envelopes,
and oversized/non-JSON observations fail with plain
`Error("invalid_discovered_operation")`. No cursor advances on parser failure.
The conservative 16 KiB traversal/UTF-8 budget can reject observations below the
SQL limit; SQL's final JSONB byte guard remains authoritative. Inputs are not
mutated; raw references are retained, so callers must not mutate fetched DTOs.
This helper performs no HTTP, ambient-clock read, database write, signing or
funding decision. A hash plus successful DTO flags is **not independent ledger
execution evidence**: pinned trusted fetching, complete scan coverage, paginated
retrieval and runtime integration remain unimplemented. T1 and D1 are not complete.

### Database boundary

`015_d1_testnet_custody.sql` adds private activation/preparation overlay tables and service-role-only SECURITY DEFINER RPCs with empty search paths. It does not change the recovered functions/tables, backfill historical rows, release capacity on expiry, or invent new accounting counters.

`d1_activate_pool(namespace UUID, pool text, first_ledger bigint)` is an explicit immutable **operator-side** boundary, not an HTTP action. It rejects pools already present in historical accounting and conflicting activation replays. A future activation requires independent evidence that the pool is newly created and has no historical funds; an empty accounting table alone cannot establish that ledger fact. Payments before the boundary cannot enter preparation. This foundation did not activate
on startup; its fixture evidence makes no assertion about remote activation state.

`d1_prepare(input JSONB)` accepts only backend-verified facts. It checks the versioned memo/deadline binding itself, rejects historical request/payment adoption, serializes preparations per pool, and preserves the recovered request/payment lock and allocation-capacity invariants. Only the service role can invoke it; wallet roles cannot execute or read its private state. This database lock is **not a Stellar source-sequence lock**.

The entrypoint reads `D1_POOL_PUBLIC_KEY`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` only in its runtime. No real values or secret pool seed are included. It deliberately constructs a **public-only** pool key, so this incomplete foundation cannot sign. Tests never execute the entrypoint, retrieve credentials, contact Horizon or connect to a remote database.

### Historical fixture verification

The selected CB database fixtures use the checked-in main SQL, not recovery JSON.
The [test-only loader](tests/fixtures/retained-schema-loader.cjs) checks both files
before applying `retained-014.sql`, then `retained-20261011060218.sql`, whole and in
that order. The loader check proves neither equality with a historical snapshot
nor SQL runtime compatibility.

The CB [preparation suite](tests/integration/preparation.test.cjs) applies `015`–`019`
after that bootstrap. It is not the main preparation/fence or ownership fixture
above. It exercises preparation and replay, lock timing, sequence exclusivity,
integer bounds and grants. Its test-only snapshot RPC hashes affected rows and
counters around rejects; it grants no production access. Do not run a glob of
integration tests or treat this fixture history as proof of the merged migration chain.

The historical Linux launcher requires a non-root PostgreSQL test user and an
absolute `D1_TOOL_ROOT`. Missing or relative values fail before fixture creation with
`Linux fixtures require an absolute D1_TOOL_ROOT.` It does not forward ambient
settings; it supplies `PGHOST=127.0.0.1` and `PGDATABASE=postgres`. Use system temp
outside the worktree. The Linux harness checks stopped status and removes its fixture.
On Windows the launcher receives only system-directory variables, and the harness
reports scratch paths for parent cleanup after verifying stopped status. The resolver
unit tests cover those defaults structurally, not a Windows integration run. Loopback
and sanitized settings are not an OS network sandbox or deployment proof.
The historical Windows PostgreSQL EDB archive lacked an independently verified
publisher checksum. That provenance limitation is separate from the structural-only
Windows checks; this merge does not establish the archive's current provenance.

### Linux path preflight for selected CB admission fixtures

The `048`–`053` SQL fixtures and the automatic refund admission fixture no longer
require a particular checkout name. For a separately authorized run as a non-root
Linux user, set `D1_TOOL_ROOT` to the canonical absolute directory of the already
provisioned, operator-approved isolated toolchain and `TMPDIR` to its existing
`$D1_TOOL_ROOT/tmp` directory. Keep this scratch directory outside the checkout,
owned by the test user, with mode `0700`. The fixtures still create and remove
individual temporary clusters beneath it.

Only `$D1_TOOL_ROOT/run-isolated.cjs` is accepted; it must be a readable regular
file. The launcher, scratch directory and tool-root path must not be symlinks.
The launcher and tool-root directories must be owned by root or the test user
and not writable by other users, except for sticky ancestors such as `/tmp`.
These are path and permission checks, not toolchain provenance verification.

Invalid paths stop before any child process or loopback socket is opened:

| Diagnostic | Check |
| --- | --- |
| `Linux fixtures require an absolute D1_TOOL_ROOT.` | Missing or nonabsolute tool root. |
| `Fixture D1_TOOL_ROOT must be a canonical, trusted directory.` | Noncanonical path, symlink, or untrusted directory. |
| `Fixture launcher must be the trusted run-isolated.cjs file.` | Unexpected, missing, or unsafe launcher. |
| `Fixture TMPDIR must be the private tool-root tmp directory outside the checkout.` | Scratch location, ownership, or permissions do not match. |

### What the original foundation did not prove

This list records the limits of the original foundation, not an inventory of what is
implemented in the full CB branch:

- Trusted Horizon fetching, anchored scan coverage and paginated record retrieval for every new-pool donation, including missing/wrong incident memos and donations never browser-notified. The pure T1b parser checks input/XDR consistency; neither it nor the 019 journal proves complete chain history or execution.
- Connecting the trusted local coordinator to independently authenticated authorized issuance, with ledger fee/reserve/trustline checks and verified ledger outcomes. Local unsigned planning alone does not issue a claimable balance.
- Durable exact signed-envelope/hash intents before broadcast, integration of the exclusive source ownership with definitive outcome reconciliation after timeout or persistence failure.
- Authenticated admin sweep, atomic claim+original-donor payment for eligible issued balances, unissued remainder refunds and durable issued/unissued accounting. There is no refund fallback or generic signing endpoint.
- Integration guards preventing legacy service-role accounting callers from registering/allocating new D1 pool payments outside this overlay. Existing contracts are deliberately unchanged, so their direct use cannot be treated as D1 proof.

The original preparation fixtures do not establish full-lifecycle authorization, funds
safety, ordering, idempotency, or runtime readiness. These need separate acceptance
evidence for the integrated system.
