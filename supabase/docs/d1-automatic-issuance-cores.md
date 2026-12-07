# Owner-only issuance journal cores (064)

Migration 064 adds the complete issuance and namespace-evidence graph without changing any existing SQL function, grant, or data. No application role can execute these cores. They do not confer issuance authority or establish that a claimable balance exists.

## Dispatcher contract

- Before calling a core, a future dispatcher must authenticate the service scope and bind the actor, request and pool to the immutable 063 preparation. Namespace evidence calls take a namespace UUID, not a request UUID; derive that namespace from the same trusted binding. Pass the actual actor as `p_authorized_by`, never an admin fallback.
- Migrate under the trusted owner with no concurrent schema DDL. All source and metadata pins are checked before clone creation. Unexpected ACLs, including custom default grants, abort the whole transaction.
- These are the original journals and locks, not a new spending lane. An unknown attempt stays reconcile-only. Recording included-result evidence never retires or transfers 033's active sequence. Opaque SQL artifacts are not signatures, submission, or positive chain evidence.

## Exact private API

In the lists below, prepend `public.` and append `_automatic_core` to each name **before** its parentheses. Every core returns `jsonb`; the first two parameters are the indicated UUID and `p_authorized_by text`. Only the two lists have defaults (`p_after text DEFAULT '0'`, `p_limit integer DEFAULT 100`). The argument names are pinned in the migration.

| First argument | Remaining signatures after the mandatory UUID and actor |
|---|---|
| `p_request_id` | `d1_register_issuance_intent()` · `d1_reserve_issuance_sequence(text)` · `d1_load_unsigned_transaction()` · `d1_save_unsigned_transaction(text,text)` |
| `p_request_id` | `d1_load_issuance_fee_commitments()` · `d1_record_issuance_fee_commitment(text,text)` · `d1_load_initial_financial_observation(text)` · `d1_record_initial_financial_observation(jsonb)` · `d1_record_fresh_initial_financial_observation(jsonb)` |
| `p_request_id` | `d1_load_signed_transaction()` · `d1_record_signed_transaction(text,text)` · `d1_load_submission_attempt()` · `d1_claim_submission_attempt(text,uuid)` · `d1_load_issuance_outcome()` · `d1_record_issuance_outcome(jsonb)` |
| `p_namespace` | `d1_load_active_issuance_sequence()` · `d1_load_discovery_checkpoint()` · `d1_record_discovery_page(jsonb)` · `d1_load_discovery_state()` |
| `p_namespace` | `d1_load_operating_credit(text)` · `d1_record_operating_credit(jsonb)` · `d1_load_operating_credit_state()` · `d1_list_operating_credits(text,integer)` |
| `p_namespace` | `d1_load_transaction_history_state()` · `d1_record_transaction_page(jsonb)` · `d1_list_transaction_records(text,integer)` |

## What to verify

1. Match the pre-064 source pins and the independent post-transform byte pins. Only membership gates and qualified call targets change. All 048 ID/key checks stay in place. The shared key validator is pinned and is not cloned.
2. In the 051/055 clones, the old refund branch now runs unconditionally without a membership lookup: it derives the pool, locks and checks that binding, and rechecks the preparation under a share lock before the original rediscovery. The 050/052 namespace clones instead resolve and lock the authoritative pool directly with the original post-gate lookup; there is no provisional scope lookup to authorize.
3. Run `supabase/tests/integration/automatic-issuance-cores.test.cjs` with the authorized isolated PostgreSQL toolchain. It checks original definitions, OIDs, ACLs and rows, rollback on drift, owner-only persistence, rejected writes, manual and refund separation, and the absence of attempt rearming or sequence retirement.
