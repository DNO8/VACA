# Remainder financial evidence without age expiry

T62 / S34 adds an opt-in TypeScript policy for **remainder** financial evidence. This library change does not change the automatic or manual dispatch defaults. The five-minute eligibility cutoff and transaction validity limits still apply.

## Evidence format

| Mode | `funding.maximumAgeSeconds` | `funding.expiresAt` | Snapshot `expiresAt` |
| --- | --- | --- | --- |
| Finite | Integer from 1 to 30 | Checkpoint close plus the numeric policy | Same finite value |
| No age expiry | `null` | `null` | `null` |

All three keys are required. No-age mode is selected by passing an explicit `maximumAgeSeconds: null` on the private remainder policy. The financial snapshot uses the same kind and revision and preserves the explicit nulls in the JSON sent for 044 storage. Missing fields, mixed modes, string `"null"`, and invalid numeric values fail closed. The SQL receipt hash binds the actual JSON; TypeScript validates the returned bytes and hash bindings without substituting a JavaScript hash. No historical receipt is rewritten or converted to no age expiry.

A submission attempt's `expires_at` must match the 044 snapshot's `expiresAt` exactly, including null. Historical signing, submission, and outcome reads handle either mode without acquiring new authority. An unresolved attempt in no-age mode is pending only until the candidate's transaction `valid_until`; a finite attempt is pending until the earlier of its evidence expiry and that transaction bound. A submission ACK does not prove inclusion or settlement.

## Guards that still apply

- Original confirmation plus 300 seconds; candidate and signed XDR timebounds, and the live `valid_until` check before effects and after awaits.
- Safe monotonic clocks, observation chronology, and the independently configured future tolerance (at most two seconds).
- Original/scope/account/claim-set binding, financial arithmetic, account and membership rereads, database authorization, hash and nonce validation, and one-shot signing/submission ownership. Replay remains read-only; expiry does not release an attempt.
- Other financial lanes remain finite. Runtime execution, provider timeouts and operational limits are not evidence-age settings.

The opt-in must not be activated until the isolated TypeScript and SQL gates pass. These component tests are not the full T58 financial proof.
