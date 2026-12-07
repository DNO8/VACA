# Remainder evidence: explicit no-age SQL contract

Migration `077_d1_remainder_no_age_evidence.sql` adds opt-in support. Production callers are not activated by this migration alone. Historical finite receipts are not rewritten or renewed.

## Representation

The required JSON keys `funding.maximumAgeSeconds`, `funding.expiresAt`, and snapshot `expiresAt` must all contain JSON `null` for no-age evidence. Missing, mixed, string-null and malformed values are rejected. Numeric evidence keeps the original finite age rules and boundary comparisons. Submission `expires_at` copies the exact JSON value; hashes continue to cover PostgreSQL's canonical JSONB text encoded as UTF-8.

No-age removes age-based rejection only. This explicitly permits older observations, so freshness is no longer a guarantee of this mode. Future tolerance (at most two seconds), timestamp chronology, confirmed-at plus300 eligibility, candidate/transaction `valid_until`, complete current membership rereads, independent income/money validation, scope/actor checks and post-lock revalidation remain. One-shot signing and submission ownership, immutable receipts, and actual outcome inclusion requirements remain unchanged.

## Migration safety

077 checks the exact effective post-058 function-body fingerprints and ACLs before preparing both changes. It preserves the existing service-admission code and replaces only the named expiry validation blocks. Both definitions are prepared before any DDL; all non-body pg_proc fields, OIDs and comments must remain identical afterward or the transaction rolls back. No data backfill, grants or table changes occur. Unknown or already-replaced definitions are refused rather than silently patched.

Historical submission readback explicitly distinguishes null and finite evidence. A null attempt's original claim must precede the real candidate validity bound; it is not a new evidence expiry, renewal, or permission to send again.

## Verification scope

`supabase/tests/integration/remainder-no-age-evidence.test.cjs` runs one public-RPC contract against a disposable SQL-only fixture. The owned S5 adapter lives in `.tooling/remainder-no-age/`; it retains commands, exact streams, native ownership/cleanup and source pins. The admission baseline is015–058 followed by077; this is not yet the complete migration stack or SDK/financial acceptance. AQID/BAUG are opaque SQL fixture bytes, not chain evidence. T62 still needs independent verification and activation; T58 still owns complete financial settlement/replay proof.
