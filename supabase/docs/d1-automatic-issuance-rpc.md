# Bind issuance journal calls to an automatic preparation

`createAutomaticIssuanceRpc` gives existing journal adapters an RPC client bound to one authenticated issuance service and its persisted automatic preparation. It is a server-side adapter, not an authentication step or proof that a claimable balance exists.

## Bind once, then use the existing adapters

After service authentication and validation of the [automatic preparation receipt](d1-automatic-preparation.md), bind the trusted service context and the request ID returned by SQL:

```ts
const journalClient = createAutomaticIssuanceRpc(
  { actor, namespace, pool, request_id: receipt.request_id },
  backendClient,
);
const database = new CustodyDatabase(journalClient);
```

Do not take any binding fields from a payment notification, invent a request ID, or use an admin or refund identity. The unchanged manual adapters can still use their original client.

## What crosses the boundary

| Layer | Responsibility |
| --- | --- |
| Legacy input | Only the 26 original journal names pinned in `064_d1_automatic_issuance_cores.sql` are allowed. Each signature requires the bound `p_authorized_by` and either its `p_request_id` (15 operations) or its `p_namespace` (11 operations), never both. |
| Bound facade | One call to `d1_automatic_issuance` sends bound `p_actor`, `p_namespace`, `p_pool`, and `p_request_id`, the allowlisted `p_operation`, and only the original non-identity arguments in `p_payload`. Text and UUID wire arguments must be strings; JSONB values keep their JSON content for SQL validation. |
| SQL dispatcher | On every call, recheck live 062 service scope and the bound request's immutable 063 and canonical preparation provenance. Namespace reads cover accounting across that namespace; returned records do not confer ownership of another request. |

For `d1_list_transaction_records` and `d1_list_operating_credits`, omit `p_after` and/or `p_limit` to select SQL's respective `"0"` and `100` defaults. Supplied values must be a string and an integer number, respectively. Explicit `null` is invalid.

## Handle errors without retrying here

| Local error | Meaning (no backend call) |
| --- | --- |
| `22023 invalid_automatic_issuance_operation` | The name is not on the journal allowlist. |
| `22023 invalid_automatic_issuance_arguments` | An argument is missing, extra, or incorrectly typed. |
| `42501 unauthorized_issuance_service_scope` | A well-formed identity argument does not match the bound actor, request, or namespace. |

Valid calls return the backend result unchanged, including backend errors; transport rejections remain rejected. There is no retry or fallback. Host wiring, signing, submission, positive observation, and sequence retirement are outside this facade. The focused test `supabase/tests/unit/automatic-issuance-rpc.test.ts` uses a recording fake backend, not the SQL dispatcher or a live service.
