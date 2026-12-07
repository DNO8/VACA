# Prepare a confirmed Testnet payment automatically

The local adapter verifies a payment hint and returns a matching **persisted preparation** receipt. It does not submit a transaction, issue a claimable balance (CB), or observe one. A confirmed payment alone is not a preparation, and an allocated receipt is not evidence that a CB exists.

## Call the adapter from a trusted host

1. Authenticate the dedicated issuance service and resolve its `{ actor, namespace, pool }` from trusted server context. This adapter does not authenticate callers. Host wiring is a separate task; do not use a wallet/admin identity or refund scope in its place.
2. Bind that context with `createAutomaticPreparation(service, { payments, client })`. Supply the existing `TestnetPayments` reader and a backend RPC client. Pass only the decoded notification as input:
   ```ts
   const receipt = await prepare({ transaction_hash, operation_id, incident_id });
   ```
   The hash is lowercase hex, the operation ID is a decimal string, and the incident ID is the exact value committed in the payment memo. Extra fields are rejected before lookup.
3. Continue only on a matching revision-1 `allocated` receipt. Its request ID and reservation came from SQL. The returned deadline must equal the verified payment's original `confirmed_at + 300`, not merely have valid timestamp syntax. Subsequent submission and positive on-chain observation are separate states.

## Who decides what

| Boundary | Responsibility |
| --- | --- |
| Testnet reader | Confirm a successful single-operation payment and supply its original donor, destination, asset, exact amount, timestamp, ledger, and memo. Existing exclusions such as muxed accounts and multi-operation transactions still apply. |
| Adapter | Bind the verified hash and operation to the hint, the destination to the server pool, and the memo to `SHA-256("vaca.d1.donation.v1\n" + incident_id)`. Call `d1_prepare_automatic` once with the unchanged payment facts. |
| SQL 063 | Recheck live issuance-service membership for the exact scope. Allocate the full verified amount to the incident's registered beneficiary and derive the request ID and original deadline. Existing fee and reserve rules are unchanged. |

## Handle errors without guessing

- Invalid hints and failed proof verification never call the RPC. Explicit SQL scope denial, payment conflict, and expiry are returned as failures, not preparation.
- A transport failure, unrecognized RPC error, or malformed or mismatched receipt returns `automatic_preparation_unknown`. Receipt timestamps must contain real calendar dates; valid database offsets and fractional seconds are preserved. The DB may already have persisted the preparation. The adapter neither retries nor fabricates a request ID.
- A separate invocation can re-verify the same hint under the same service context and send the same economic proof. SQL alone distinguishes expired new admission from exact replay of the original preparation; the adapter does not extend or preemptively expire the deadline.

For focused verification use `supabase/tests/unit/automatic-preparation.test.ts` with the authorized isolated offline runner. The fixtures inject Horizon responses and RPC outcomes; no signing, deployment, or financial execution is required.
