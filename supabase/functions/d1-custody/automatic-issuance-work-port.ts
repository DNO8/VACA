import type { AutomaticIssuanceProgress } from "./automatic-issuance-processor.ts";

/** Scheduling evidence; historical cb_seen never promises current CB availability. */
export interface AutomaticIssuanceWork {
  readonly operation_id: string;
  readonly transaction_hash: string;
  readonly memo_hash: string;
  readonly confirmed_at: number;
  readonly ledger: number;
  readonly incident_id: string | null;
  readonly version: string;
  readonly due_at: string | null;
  readonly disposition: "ready" | "unresolved" | "ambiguous" | "manual_review" | "expired_unprepared" | "complete";
  readonly last_phase: AutomaticIssuanceProgress["phase"] | null;
  readonly request_id: string | null;
  readonly attempt_id: string | null;
  readonly outcome: "success" | "failed" | null;
  readonly retired: boolean;
  readonly cb_seen: boolean;
}

export type AutomaticIssuanceWorkSelection =
  | Readonly<{ status: "idle" | "held"; work: null }>
  | Readonly<{ status: "selected"; work: AutomaticIssuanceWork }>;

export type AutomaticIssuanceWorkReport = AutomaticIssuanceProgress |
  Readonly<{ phase: "retry" | "pre_admission_expired"; request_id: null }>;

/** Only the scoped implementation validates and persists these reports. */
export interface AutomaticIssuanceWorkPort {
  select(): Promise<AutomaticIssuanceWorkSelection>;
  record(work: AutomaticIssuanceWork, report: AutomaticIssuanceWorkReport): Promise<AutomaticIssuanceWork>;
}
