# Run one bounded automatic issuance tick

`createAutomaticIssuanceTick({ scan, work, process, retire })` captures already-authorized capabilities and returns a zero-argument `() => Promise<void>`. This module is not mounted: it does not authenticate, schedule, access SQL directly, or issue signatures.

## What each tick does

| Step | Rule |
| --- | --- |
| Scan and select | Await one canonical scan, then select once through the 069 work port. Idle, held, and non-ready work stop here. |
| Process | For ready work, pass a frozen transaction hash, operation ID, and incident hint only. If a request is already bound, the processor report must match it. |
| Record progress | Persist a detached, frozen report against the exact selected receipt before considering retirement. |
| Retire and refresh | Only `included_unobserved` and `cb_observed` with a recorded `retired: false` can call retirement. Ignore the retirement return and refresh with `retry` and a null request ID, using the exact receipt from the first write. |

## Errors and evidence

- A thrown call stops the tick without retry or compensation. A later invocation starts with fresh selection and relies on persistent CAS and issuance journals, not an in-process lock.
- Malformed actionable work or an unusable recorded retirement flag throws `invalid_automatic_issuance_work`; malformed or foreign processor reports throw `invalid_automatic_issuance_progress` before writing them. The work port owns full receipt validation.
- A confirmed payment, preparation, submission acknowledgment, positive inclusion, and a current CB observation are distinct. The tick returns void; neither a retirement reply nor historical `cb_seen` establishes current availability.

`supabase/tests/unit/automatic-issuance-tick.test.ts` checks call order, error cutoffs, and per-invocation receipt identity with isolated capabilities. Host composition and end-to-end acceptance are separate work.
