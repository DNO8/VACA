# Scope automatic CB issuance without granting admin access

Migration `062` installs an **empty** issuance registry. Only a trusted database operator can enroll or revoke a dedicated service wallet for one exact `(actor, namespace, pool)` tuple. It does not enroll anyone, expose an automatic endpoint, or create a claimable balance (CB).

## Operator interface

These are SQL signatures, not application RPCs. Keep `PUBLIC`, `anon`, `authenticated` and `service_role` ungranted on all three functions and the registry; the registry also has RLS enabled.

| Function | Result |
| --- | --- |
| `d1_enroll_issuance_service_scope(actor text, namespace uuid, pool text)` | `enrolled` for a new or repeated exact tuple with valid keys, a current pool binding and a dedicated actor. Invalid enrollment raises `22023 / invalid_issuance_service_scope`. |
| `d1_revoke_issuance_service_scope(actor text, namespace uuid, pool text)` | `revoked` for a well-formed exact tuple, even if stale or absent. Malformed arguments raise `22023 / invalid_issuance_service_scope`. |
| `d1_require_issuance_service_scope(actor text, namespace uuid, pool text)` | Private `void` assertion. Invalid or unauthorized tuples raise `42501 / unauthorized_issuance_service_scope`. |

A pool signer, admin, or refund-only member cannot use that identity or membership as issuance authority. A key used by any registered pool or listed in `admin_wallets` is not eligible. Enrollment and admission check for those conflicts; revocation can still remove exact rows after a binding or actor role changes. If a binding changes, revoke the old tuple explicitly: restoring the same binding doesn't delete an existing row.

## Future automatic caller

Derive `actor` from the authenticated service identity and `namespace` and `pool` from the verified payment context. The gate checks authorization, **not** authentication. Call it inside the authorized `SECURITY DEFINER` transaction, before locking the pool or touching ledger state. Do not grant application roles direct access or pass a substitute admin key.

The gate holds `FOR SHARE` on the membership and `FOR UPDATE` on the matching pool through the transaction. Revocation waits for admitted work to finish; it does not cancel it. Enrollment and revocation serialize even on an absent tuple. Before repurposing a service key as an admin or pool signer, revoke its issuance scopes and let admitted transactions finish; the conflict checks are reads, not locks on the admin directory or other pools. Neither scope operation alters manual/refund access, financial counters, or sequence ownership.

## Local verification

With the isolated Linux toolchain set as `D1_TOOL_ROOT`, run `node --test supabase/tests/integration/issuance-service-scope.test.cjs`. The test uses disposable PostgreSQL and synthetic public keys. It checks exact operator behavior, private ACLs, binding changes and lock waits, plus unchanged manual/refund definitions, replay and counter state. It does not test service authentication, CB creation, signing, deployment, or settlement.
