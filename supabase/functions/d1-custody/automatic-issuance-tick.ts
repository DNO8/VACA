import type {
  AutomaticIssuanceNotification, AutomaticIssuanceProgress,
} from "./automatic-issuance-processor.ts";
import type { AutomaticIssuanceWorkPort } from "./automatic-issuance-work-port.ts";

export interface AutomaticIssuanceTickDependencies {
  readonly scan: () => Promise<unknown>;
  readonly work: AutomaticIssuanceWorkPort;
  readonly process: (notification: AutomaticIssuanceNotification, canContinue: () => boolean) => Promise<AutomaticIssuanceProgress>;
  readonly retire: (request_id: string) => Promise<unknown>;
}

type Phase = AutomaticIssuanceProgress["phase"];
const phases: ReadonlySet<unknown> = new Set<Phase>([
  "discovery_pending", "history_pending", "submission_acknowledged", "submission_unknown",
  "attempt_pending", "issuance_failed", "included_unobserved", "cb_observed",
]);
const hash = /^[0-9a-f]{64}$/;
const operation = /^[1-9][0-9]{0,19}$/;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const refresh = Object.freeze({ phase: "retry", request_id: null } as const);
const invalidWork = () => new Error("invalid_automatic_issuance_work");

function object(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function data(value: unknown, key: string): unknown {
  return object(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}
function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}
function isPhase(value: unknown): value is Phase {
  return phases.has(value);
}
function snapshotProgress(value: unknown, expected: string | null): AutomaticIssuanceProgress {
  const request_id = data(value, "request_id"), phase = data(value, "phase");
  if (!object(value) || Reflect.ownKeys(value).length !== 2 || !isUuid(request_id) ||
      !isPhase(phase) || (expected !== null && request_id !== expected)) {
    throw new Error("invalid_automatic_issuance_progress");
  }
  return Object.freeze({ request_id, phase });
}

/** One bounded turn over already-authorized capabilities. No outcome is returned to the caller. */
export function createAutomaticIssuanceTick(dependencies: AutomaticIssuanceTickDependencies): () => Promise<void> {
  const work = dependencies.work;
  const scan = dependencies.scan.bind(dependencies), select = work.select.bind(work);
  const process = dependencies.process.bind(dependencies), record = work.record.bind(work);
  const retire = dependencies.retire.bind(dependencies);

  return async () => {
    // Reserve most of the worker's 25s window for financial checks and submission.
    const started = performance.now();
    const canContinue = () => performance.now() - started < 5_000;
    await scan();
    const selection = await select();
    if (selection.status !== "selected" || selection.work.disposition !== "ready") return;
    const selected = selection.work;
    const transaction_hash = data(selected, "transaction_hash"), operation_id = data(selected, "operation_id");
    const incident_id = data(selected, "incident_id"), priorRequest = data(selected, "request_id");
    if (typeof transaction_hash !== "string" || !hash.test(transaction_hash) ||
        typeof operation_id !== "string" || !operation.test(operation_id) || BigInt(operation_id) > 18446744073709551615n ||
        typeof incident_id !== "string" || (priorRequest !== null && !isUuid(priorRequest))) {
      throw invalidWork();
    }
    const notification = Object.freeze({ transaction_hash, operation_id, incident_id });
    const progress = snapshotProgress(await process(notification, canContinue), priorRequest);
    const recorded = await record(selected, progress);
    if (progress.phase !== "included_unobserved" && progress.phase !== "cb_observed") return;
    const retired = data(recorded, "retired");
    if (typeof retired !== "boolean") throw invalidWork();
    if (!retired) {
      await retire(progress.request_id);
      await record(recorded, refresh);
    }
  };
}
