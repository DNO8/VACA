import { hash, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import type { CustodyDatabase, TestnetPayments } from "./adapters.ts";
import { CustodyError, type Preparation, type VerifiedPayment } from "./handler.ts";

/** Supplied by the trusted host after service authentication, never from the notification. */
export interface AutomaticPreparationServiceContext {
  readonly actor: string;
  readonly namespace: string;
  readonly pool: string;
}

export interface AutomaticPreparationDependencies {
  readonly payments: Pick<TestnetPayments, "payment">;
  readonly client: ConstructorParameters<typeof CustodyDatabase>[0];
}

export interface AutomaticPreparationReceipt {
  revision: 1;
  state: "allocated";
  request_id: string;
  allocation: {
    state: "allocated";
    allocated_at: string;
    payment: Preparation["payment"];
    allocated_amount: string;
    reservation: {
      state: "reserved";
      reserved_at: string;
      request_id: string;
      authorized_by: string;
      request: Preparation["request"];
    };
  };
}

const hashId = /^[0-9a-f]{64}$/;
const operationId = /^[1-9][0-9]{0,18}$/;
const incidentId = /^[!-~]([ -~]{0,254}[!-~])?$/;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const utcSecond = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const databaseTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const unknownPreparation = () => new CustodyError("automatic_preparation_unknown", 503);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return record(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function matchesAsset(value: unknown, asset: VerifiedPayment["asset"]): boolean {
  return asset.type === "native"
    ? exact(value, "type") && value.type === "native"
    : exact(value, "type", "code", "issuer") && value.type === "issued" &&
      value.code === asset.code && value.issuer === asset.issuer;
}

function timestamp(value: unknown, grammar: RegExp): boolean {
  if (typeof value !== "string" || !grammar.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

function matchesReceipt(
  value: unknown, proof: VerifiedPayment, incident: string, actor: string,
): value is AutomaticPreparationReceipt {
  if (!exact(value, "revision", "state", "request_id", "allocation") || value.revision !== 1 ||
    value.state !== "allocated" || typeof value.request_id !== "string" || !uuidV4.test(value.request_id)) {
    return false;
  }
  const a = value.allocation;
  if (!exact(a, "state", "allocated_at", "payment", "allocated_amount", "reservation") ||
    a.state !== "allocated" || !timestamp(a.allocated_at, databaseTimestamp) || a.allocated_amount !== proof.amount) {
    return false;
  }
  const p = a.payment;
  if (!exact(p, "transaction_hash", "operation_id", "donor", "pool", "asset", "amount") ||
    p.transaction_hash !== proof.transaction_hash || p.operation_id !== proof.operation_id ||
    p.donor !== proof.donor || p.pool !== proof.pool || p.amount !== proof.amount ||
    !matchesAsset(p.asset, proof.asset)) return false;
  const r = a.reservation;
  if (!exact(r, "state", "reserved_at", "request_id", "authorized_by", "request") ||
    r.state !== "reserved" || r.request_id !== value.request_id || r.authorized_by !== actor ||
    !timestamp(r.reserved_at, databaseTimestamp)) return false;
  const request = r.request;
  return exact(request, "version", "incident_id", "donor", "beneficiary", "asset", "amount", "deadline") &&
    request.version === 1 && request.incident_id === incident && request.donor === proof.donor &&
    request.amount === proof.amount && matchesAsset(request.asset, proof.asset) &&
    typeof request.beneficiary === "string" && StrKey.isValidEd25519PublicKey(request.beneficiary) &&
    timestamp(request.deadline, utcSecond) &&
    request.deadline === new Date((proof.confirmed_at + 300) * 1000).toISOString().replace(".000Z", "Z");
}

function rejection(error: unknown): CustodyError {
  if (record(error)) {
    if (error.code === "42501" && error.message === "unauthorized_issuance_service_scope") {
      return new CustodyError(error.message, 403);
    }
    if (error.code === "23505" && error.message === "automatic_payment_conflict") {
      return new CustodyError(error.message, 409);
    }
    if (error.code === "22023" && error.message === "deadline_expired") {
      return new CustodyError(error.message, 410);
    }
  }
  return unknownPreparation();
}

/** Confirm a hinted payment and request persisted preparation only; never sign, submit or observe a CB. */
export function createAutomaticPreparation(
  { actor, namespace, pool }: AutomaticPreparationServiceContext,
  { payments, client }: AutomaticPreparationDependencies,
): (notification: unknown) => Promise<AutomaticPreparationReceipt> {
  return async (notification) => {
    if (!exact(notification, "transaction_hash", "operation_id", "incident_id")) {
      throw new CustodyError("invalid_request", 400);
    }
    const { transaction_hash, operation_id, incident_id } = notification;
    if (typeof transaction_hash !== "string" || !hashId.test(transaction_hash) ||
      typeof operation_id !== "string" || !operationId.test(operation_id) ||
      typeof incident_id !== "string" || !incidentId.test(incident_id)) {
      throw new CustodyError("invalid_request", 400);
    }
    let verified: VerifiedPayment;
    try {
      verified = await payments.payment(transaction_hash, operation_id);
    } catch (error) {
      if (error instanceof CustodyError) throw error;
      throw new CustodyError("dependency_unavailable", 503);
    }
    const memo = hash(Buffer.from(`vaca.d1.donation.v1\n${incident_id}`)).toString("hex");
    if (verified.transaction_hash !== transaction_hash || verified.operation_id !== operation_id ||
      verified.pool !== pool || verified.memo_hash !== memo) {
      throw new CustodyError("payment_mismatch", 422);
    }
    const proof: VerifiedPayment = {
      transaction_hash: verified.transaction_hash, operation_id: verified.operation_id,
      donor: verified.donor, pool: verified.pool, asset: verified.asset, amount: verified.amount,
      confirmed_at: verified.confirmed_at, ledger: verified.ledger, memo_hash: verified.memo_hash,
    };
    // SQL owns age, expiry and exact replay. Do not retry here or invent a request ID.
    let result;
    try {
      result = await client.rpc("d1_prepare_automatic", {
        p_actor: actor, p_namespace: namespace, p_pool: pool, p_incident_id: incident_id, p_proof: proof,
      });
    } catch {
      throw unknownPreparation();
    }
    if (!record(result)) throw unknownPreparation();
    if (result.error !== null) throw result.data === null ? rejection(result.error) : unknownPreparation();
    if (!matchesReceipt(result.data, proof, incident_id, actor)) throw unknownPreparation();
    return result.data;
  };
}
