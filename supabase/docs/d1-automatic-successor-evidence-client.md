# Automatic successor evidence client (local, unmounted)

`createAutomaticSuccessorEvidence(scope, client)` captures the authenticated host's
`actor`, `namespace`, `pool`, `request_id` and the trusted RPC receiver. Invoke the
returned function with no arguments. It issues one `d1_load_automatic_successor_evidence`
read with the four captured identities, without fallback or retry.

The result is a detached, deeply frozen revision-1 TESTNET DTO. The reader checks
exact fields and scope identity, decimal/ledger bounds, prior-entry ordering and
uniqueness, and the 1 MiB/1,000-record limits. Prior actors can differ from the
current actor. SQL alone establishes live authorization, completeness, canonical
joins and the evidence digest. The client treats that digest as opaque lowercase
hex; compact JSON sizing does not reproduce PostgreSQL JSONB serialization.

A complete-history DTO must also be internally consistent: at least one page,
no more than 100 records per recorded page, and a zero cursor exactly when there
are zero records. Each original payment's transaction position must be at or
before the final transaction cursor, including within the same ledger. These
checks reject contradictory replies; they do not replace SQL provenance proof.

Invalid factory scope or any read argument: `400 invalid_request`, no RPC. An
exact SQL `42501 unauthorized_issuance_service_scope` reply maps to the same code
with status `403`. Other transport failures and invalid DTOs map to
`503 automatic_successor_evidence_unavailable` with no raw details.

This capability does not wire a host, persist a snapshot, claim, sign, or submit.
It does not change the manual/B paths or the migration-065 facade.
