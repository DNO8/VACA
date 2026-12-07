# D1 automatic preparation: private building blocks only

Migration [061](../migrations/061_d1_automatic_preparation_cores.sql) installs three SQL cores that can persist the real, non-admin `authorized_by` actor. It adds no tables or capacity counters and changes no manual function or application grant. It does **not** admit a service, confirm a chain payment, or create a claimable balance (CB).

## Boundary to review first

| Core | What it preserves |
|---|---|
| `d1_reserve_release_automatic_core(uuid,text,jsonb)` | Canonical request validation, immutable actor/request comparison, and the incident share lock and registered-beneficiary check on a new reservation. |
| `d1_allocate_donation_automatic_core(uuid,text,jsonb,text)` | Canonical payment, donor and asset binding, request-before-payment locking, immutable payment comparison, and the existing atomic payment-capacity increment. |
| `d1_prepare_automatic_core(jsonb)` | Activated-pool serialization, activation ledger, incident memo and `confirmed_at + 300` deadline, exact replay and historical-request/payment fences. New preparation and its reservation/allocation commit or roll back together. |

`PUBLIC`, `anon`, `authenticated`, and `service_role` cannot execute any core. The actor argument is an audit identity, **not** an authorization check or proof of wallet control. A later scoped admission unit must verify the payment and actor, enforce one immutable economic identity and full-payment allocation, and use the registered incident beneficiary. Standalone reserve and allocate are implementation details, not substitutes for preparation or admission. No fee, reserve or issuance rule is introduced here.

## How the copies stay aligned

- 061 verifies the exact SHA-256 of the canonical SQL bodies and their function metadata (including arguments, owner, execution properties, search path, and ACLs) before creating anything. Its sources are retained `014` and `20261011060218`, plus `015` as patched by `023`. The shared `release_request_valid_key`, `release_request_content`, and `donation_payment_content` validators are pinned and reused, not copied.
- It removes only the three admin-membership gates from the private bodies and redirects the two internal calls in private preparation. The old `d1_allocate_donation_private` still requires admin membership; 061 reads its verified source but never calls it. Existing manual entrypoints and the 023 legacy allocation fence remain unchanged.
- Core creation and revocation of default ACLs commit together. A source or metadata mismatch (`unexpected_d1_automatic_core_source`) or unexpected remaining grant (`unexpected_d1_automatic_core_acl`) aborts the migration. Review drift against the original sources before changing any pin.

## Local verification

Run the focused integration test with the trusted isolated Linux launcher prefix:

```sh
D1_TOOL_ROOT=/tmp/d1-auto-cb-tools-qgrfBa node --test supabase/tests/integration/automatic-preparation-cores.test.cjs
```

It loads only the required original migrations and 061 in an ephemeral loopback PostgreSQL instance. Check ACL denial, durable actor identity, rejection without changes to rows/counters, concurrent capacity and exact replay, migration rollback on drift, and the unchanged manual flow. No network APIs, signing, deployment or funds are involved.
