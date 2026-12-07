# Read automatic successor evidence without changing financial state

Migration 070 adds a dormant, `service_role`-only read. It does not change the 065 dispatcher, manual issuance, refund processing, or sequence ownership. No route calls it as part of this migration.

## Call boundary

An authenticated backend passes the exact actor, namespace, pool, and current request to `public.d1_load_automatic_successor_evidence(text, uuid, text, uuid)`. The RPC accepts no payload. It holds the 062 scope and pool locks, then shares the current preparation and its 063 provenance. Historical actors are checked against their own immutable records, not reauthorized or impersonated.

| Result | Meaning |
| --- | --- |
| Evidence with zero entries | The current request has complete, consistent financial history and no prior pool spends that require a retired CB entry. |
| Evidence with entries | All recognized earlier CBs match canonical payment, allocation, issuance, inclusion, and retirement records. Entries are ordered by numeric payment operation ID. |
| `42501 unauthorized_issuance_service_scope` | The service scope or exact current request binding is unavailable. Application roles without `EXECUTE` are denied by PostgreSQL. |
| `22023 automatic_successor_evidence_unavailable` | History is incomplete, inconsistent, too large, includes unsupported pool spending, or cannot be read from a fresh `READ COMMITTED` snapshot. |

## What to review

- The 024 financial history is checked through its terminal page and 019 discovery checkpoint, not the separate observer cursor. The result is capped at 1,000 history records and entries and 1 MiB, with no truncation or pagination.
- Every pool-spending CB needs its exact signed bytes, attempt, outcome, fee commitment, and 066 retirement. Only supported pre-principal trustline setup is accepted without a CB. Historical future-refund commitments are reported, never released.
- `evidence_hash` is SHA-256 of UTF-8 PostgreSQL JSONB text before adding the hash field. The envelope digest uses decoded Base64 bytes. Neither digest is a Stellar signature, inclusion, or consensus check.

The offline integration fixture uses public RPCs for the zero- and one-entry cases. It seeds only the additional relational journals needed to exercise two-entry ordering and duplicate rejection: the existing singleton commitment gates cannot create a second signed record in that namespace. T28 still owns snapshot/sign/claim compatibility, and T26 owns integrated verification of successive issuance. A passing SQL test is not proof of a live CB or permission to move funds.
