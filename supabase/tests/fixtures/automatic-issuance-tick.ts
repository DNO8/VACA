import type {
  AutomaticIssuanceNotification, AutomaticIssuanceProgress,
} from "../../functions/d1-custody/automatic-issuance-processor.ts";
import type {
  AutomaticIssuanceWork, AutomaticIssuanceWorkPort, AutomaticIssuanceWorkReport,
  AutomaticIssuanceWorkSelection,
} from "../../functions/d1-custody/automatic-issuance-work-port.ts";
import { deepStrictEqual as equal, ok } from "node:assert/strict";

export const request = "a1000000-0000-4000-8000-000000000001";
export const foreign = "b2000000-0000-4000-8000-000000000002";
export const progress = (phase: AutomaticIssuanceProgress["phase"] = "included_unobserved", request_id = request) =>
  ({ phase, request_id });
export const retry = { phase: "retry", request_id: null } as const;
export const selected = (overrides: Partial<AutomaticIssuanceWork> = {}) => ({
  status: "selected" as const,
  work: {
    operation_id: "4294967297", transaction_hash: "a".repeat(64), memo_hash: "b".repeat(64),
    confirmed_at: 1000, ledger: 1, incident_id: "relief: north-1", version: "1", due_at: "2026-01-02T00:00:00Z",
    disposition: "ready", last_phase: null, request_id: null, attempt_id: null, outcome: null,
    retired: false, cb_seen: false, ...overrides,
  } satisfies AutomaticIssuanceWork,
});
export const hint = ({ transaction_hash, operation_id, incident_id }: AutomaticIssuanceWork) =>
  ({ transaction_hash, operation_id, incident_id });

export type Stage = "scan" | "select" | "process" | "record" | "retire" | "refresh";
export function fixture(initial: AutomaticIssuanceWorkSelection = selected()) {
  const trace: Stage[] = [], selections = [initial], notifications: AutomaticIssuanceNotification[] = [];
  const reports: { input: AutomaticIssuanceWork; report: AutomaticIssuanceWorkReport; receipt: AutomaticIssuanceWork }[] = [];
  const retirements: string[] = [], receipts = new WeakSet<AutomaticIssuanceWork>();
  const hooks: Partial<Record<Stage, () => void | Promise<void>>> = {};
  const state = {
    result: progress() as unknown, retirementResult: undefined as unknown,
    revise: (work: AutomaticIssuanceWork, _report: AutomaticIssuanceWorkReport) => work,
  };
  const work: AutomaticIssuanceWorkPort = {
    async select() {
      equal(this, work);
      trace.push("select");
      const next = selections.shift();
      ok(next, "selection budget");
      if (next.work) receipts.add(next.work);
      await hooks.select?.();
      return next;
    },
    async record(input, report) {
      equal(this, work);
      const stage = report.phase === "retry" ? "refresh" : "record";
      trace.push(stage);
      ok(receipts.delete(input), "record must use the exact unused receipt");
      const receipt = Object.freeze(state.revise({ ...input, version: String(BigInt(input.version) + 1n),
        request_id: report.request_id ?? input.request_id }, report));
      receipts.add(receipt);
      reports.push({ input, report, receipt }); // A hook can lose the reply after persistence.
      await hooks[stage]?.();
      return receipt;
    },
  };
  const ports = {
    work,
    async scan() { equal(this, ports); trace.push("scan"); await hooks.scan?.(); return selected(); },
    async process(input: AutomaticIssuanceNotification) {
      equal(this, ports);
      trace.push("process");
      notifications.push(input);
      const result = state.result as AutomaticIssuanceProgress;
      await hooks.process?.();
      return result;
    },
    async retire(id: string) {
      equal(this, ports);
      trace.push("retire"); retirements.push(id);
      await hooks.retire?.();
      return state.retirementResult;
    },
  };
  return { ports, hooks, selections, notifications, reports, retirements, trace, state };
}
