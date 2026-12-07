# Automatic preparation admission

Migration `063_d1_automatic_preparation_admission.sql` adds the database admission boundary for automatic CB preparation. It requires migrations 061 and 062. It does **not** submit transactions or prove that a claimable balance exists.

## Trusted caller boundary

Only `service_role` can execute `d1_prepare_automatic(actor, namespace, pool, incident_id, proof)`. The backend must authenticate its issuance-service principal and independently verify the payment on the configured network before invoking this RPC. The actor and scope come from that authenticated server context, never donor-supplied identity or an administrator projected onto the request. SQL is not a network payment verifier.

The exact issuance scope must already be enrolled by an authorized operator. Enrollment starts empty; pool signing custody, admin membership, database role possession, and refund enrollment are not substitutes. The scope gate holds its membership and pool locks through the entire database transaction. Revocation therefore waits for an already admitted transaction and prevents later calls, including receipt replay.

The proof contains exactly:

- `transaction_hash`, `operation_id`, `donor`, `pool`, `asset`, `amount` — the verified payment;
- `confirmed_at` — its original integer confirmation time;
- `ledger` — its verified ledger;
- `memo_hash` — its verified incident-binding memo.

Extra fields are rejected. Callers cannot supply the preparation UUID, beneficiary, allocation amount or deadline. Existing canonical validators still validate the payment and preparation.

## Persisted result

For a new payment, admission derives a fresh server UUID, reads and locks the incident's registered beneficiary, allocates the entire verified payment, and computes the original deadline as `confirmed_at + 300`. It calls the private canonical preparation core with the real service actor. Existing fee and reserve calculations are not changed or duplicated here.

`d1_automatic_preparations` records provenance, not new balance counters. Canonical payment/allocation tables remain the source of monetary capacity. The provenance row and canonical preparation commit or roll back together. Application roles cannot read or mutate the provenance table directly.

The result is the existing preparation receipt (`revision: 1`, `state: allocated`). This state means **persisted allocation only**, not signing, submission, consensus, or CB observation.

## Replay and competing lanes

The payment's transaction hash and operation ID identify one automatic preparation globally. Exact replay requires the same actor, namespace, incident and proof; it returns the original canonical receipt without replacing beneficiary or deadline. Changing any of those facts fails with `automatic_payment_conflict` and no writes.

A payment already recorded by the manual/historical lane cannot be adopted, even when some monetary capacity remains. An automatic full allocation also prevents a competing manual allocation from spending the same capacity. Existing manual functions are unchanged. Concurrent automatic retries serialize through the existing pool lock and converge on the same receipt.

Expired unprepared payments still fail. This migration does not retroactively admit the old 500-XLM contribution, renew its deadline, create a claimable balance for it, or implement its refund.

## Checks

```sh
D1_TOOL_ROOT=/path/to/authorized/temporary/toolchain \
  node --test supabase/tests/integration/automatic-preparation-admission.test.cjs
```

The integration test uses synthetic identities and an owned loopback PostgreSQL fixture. It checks the full allocation, registered beneficiary, identity and deadline, stable economic replay, permission failures, forbidden overrides, expired/bad bindings, manual arbitration, revocation and concurrent retries. Rejections compare exit code, stdout, stderr and financial/authorization snapshots. Cleanup verifies that the owned server and fixture are gone.

Deployment, service authentication wiring, confirmed-payment orchestration, issuance sequence management and positive CB observation require their separate implementation and verification. No remote migration, enrollment, signature or funded execution is authorized by these local tests.
