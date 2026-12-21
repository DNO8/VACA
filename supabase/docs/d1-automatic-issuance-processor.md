# Process one confirmed Testnet payment without resubmitting attempts

`createAutomaticIssuanceProcessor(dependencies)` is an internal, post-authentication factory. The host supplies the enrolled service actor, namespace, pool, first ledger, operating-credit operation ID, team funders, clock, signer loader, and explicit transport. The processor accepts only `{ transaction_hash, operation_id, incident_id }`. It returns a frozen `{ request_id, phase }`; the request ID comes only from validated automatic admission.

## Read the returned phase

| Phase | What it establishes |
| --- | --- |
| `discovery_pending`, `history_pending` | Admission is persisted; the named coverage stage needs another invocation. These phases can occur before or after an attempt. |
| `submission_acknowledged` | The one-shot transport returned a matching acknowledgement. It is not inclusion or CB presence. |
| `submission_unknown`, `attempt_pending` | The claim or transport is uncertain, or a persisted attempt lacks covered inclusion. Do not submit again. |
| `issuance_failed` | The canonical journal verified an included failure. The attempt is still owned; this is not retry or release authority. |
| `included_unobserved` | The journal verified included success, but there is no validated current CB observation. This does not identify a disposition. |
| `cb_observed` | A current Testnet indexer read matched the SDK-derived CB ID, persisted economics, and inclusion-ledger floor. This is not settlement or retirement. |

## Review the boundaries

- Admission uses the unchanged Testnet payment reader and T9. All later RPCs go through T11 with the receipt's request ID and the actual service actor. A live service-scope denial stops processing; there is no admin fallback.
- A fresh scheduled turn saves income pages first, then transaction pages. After a validated short nonempty page (under 50 operations or 100 transactions), it may fetch one additional page for that stage if less than five seconds have elapsed since the tick started. This is an admission check, not a timeout or cancellation. Without a tick budget the processor still advances one page per stage. Only an empty page establishes coverage; otherwise the next tick resumes from the saved cursor. Both must have complete, aligned coverage before operating credit, account observation, unsigned planning, fees, or signing. Admission retains full registered-beneficiary allocation and the original confirmation deadline; the canonical factories retain the fee and reserve rules.
- An existing attempt only reconciles. History ingestion remains one page per stage per invocation; canonical journal validators still use their bounded reads of persisted records. The durable claim, not this processor, owns the one-shot send. Before fresh signing, reads of persisted transaction history and operating credits overlap. Both must settle successfully and agree on the discovery state before successor and account checks.
- The offline unit suite uses real preparation, binding, financial, SDK and observation factories with synthetic ports. It intercepts the transport and uses only already-expired Testnet transactions. It is not live CB evidence.

Authentication, observer mount, cursor and durable queue policy, and retirement exposure are separate integration work. This module adds no route or deployment authority.
