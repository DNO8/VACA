import { deepStrictEqual as equal } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import type { CustodyDatabase } from "../../functions/d1-custody/adapters.ts";
import type { AutomaticIssuanceWork, AutomaticIssuanceWorkReport } from "../../functions/d1-custody/automatic-issuance-work-port.ts";

type Reply = Awaited<ReturnType<ConstructorParameters<typeof CustodyDatabase>[0]["rpc"]>>;
const publicKey = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
export const scope = { actor: publicKey(31), namespace: "00000000-0000-0000-0000-000000000069", pool: publicKey(32) };
export const binding = { p_actor: scope.actor, p_namespace: scope.namespace, p_pool: scope.pool };
export const select = "d1_select_issuance_observer_work", record = "d1_record_issuance_observer_progress";
export const request = "00000000-0000-0000-0000-000000000001", attempt = "00000000-0000-0000-0000-000000000002";
export const due = "2024-02-29T12:34:56.123456+05:30";
export const ready: AutomaticIssuanceWork = Object.freeze({ operation_id: "18446744073709551615", ledger: 4294967295,
  transaction_hash: "a".repeat(64), memo_hash: "b".repeat(64), confirmed_at: 1709000000, incident_id: "Membresía / member #12",
  version: "9007199254740993", due_at: due, disposition: "ready", last_phase: null, request_id: null,
  attempt_id: null, outcome: null, retired: false, cb_seen: false });
export const included = { request_id: request, attempt_id: attempt, outcome: "success", last_phase: "included_unobserved" } as const;
export const seen = { cb_seen: true, last_phase: "cb_observed" } as const;
export const retry = { phase: "retry", request_id: null } as const;
export const envelope = (status: string, work: unknown = null) => ({ kind: "d1_issuance_observer_work", revision: 1, status, work });
export const ok = (data: unknown): Reply => ({ data, error: null });
export const next = (work: AutomaticIssuanceWork, patch: Partial<AutomaticIssuanceWork> = {}) =>
  ({ ...work, version: String(BigInt(work.version) + 1n), ...patch });
export const recordCall = (work: AutomaticIssuanceWork, report: AutomaticIssuanceWorkReport = retry) =>
  [record, { ...binding, p_operation_id: work.operation_id, p_version: work.version, p_report: report }];

export function server(initial: AutomaticIssuanceWork | null = ready, status = initial ? "selected" : "idle") {
  const calls: unknown[] = [];
  let stored = initial && { ...initial }, writes = 0, hooks = 0;
  const h = {
    calls, scope: { ...scope }, progress: {} as Partial<AutomaticIssuanceWork>,
    reply: (data: unknown): unknown => ok(data),
    snapshot: () => structuredClone({ calls, stored, writes, hooks }),
    trap: () => { hooks++; throw new Error("synthetic hook"); },
    client: { async rpc(name: string, args: Record<string, unknown>): Promise<Reply> {
      equal(this, h.client); calls.push([name, args]);
      if (name === select) return h.reply(envelope(status, stored && { ...stored })) as Reply;
      equal(name, record); equal(args.p_version, stored?.version); equal(args.p_operation_id, stored?.operation_id);
      if (!stored) throw new Error("synthetic selector unavailable");
      stored = next(stored, h.progress); writes++;
      return h.reply(envelope("recorded", { ...stored })) as Reply;
    } },
  };
  return h;
}
