import { recordBeneficiaryClaim } from "../../functions/d1-custody/beneficiary-claim-journal.ts";
import { CustodyError } from "../../functions/d1-custody/custody-error.ts";
import { DiscoveryDatabase, ingestDiscoveryPage } from "../../functions/d1-custody/discovery-ingestion.ts";
import type { RemainderExecutionDependencies } from "../../functions/d1-custody/remainder-execution.ts";
import type { RemainderFundingOptions } from "../../functions/d1-custody/remainder-funding-observation.ts";
import { TransactionHistoryDatabase, ingestTransactionPage } from "../../functions/d1-custody/transaction-ingestion.ts";
import { admin, automaticFixture, cutoff, equal, namespace, pool, requestId, scope } from "./automatic-refund.ts";

type Fixture = Awaited<ReturnType<typeof automaticFixture>>;
type Data = Record<string, unknown>;
type Client = Fixture["client"];
export const validUntil = cutoff + 60;
export const olderThanThirty = cutoff + 31;
export const lookupArgs = { p_request_id: requestId, p_authorized_by: admin };
export const construction = { feePerOperationStroops: "100", validUntil };

export async function remainderEvidenceFixture() {
  const f = await automaticFixture(false, true);
  f.control.saveRemainderCandidate = true;
  f.control.executeRemainder = true;
  await recordBeneficiaryClaim(f.client, scope, { now: f.configuration.now, fetcher: f.fetcher });
  return f;
}

export function fundingOptions(f: Fixture, maximumAgeSeconds: unknown = null, source: RemainderFundingOptions["source"] = f.source) {
  // Exercise runtime policy parsing even before the static API admits explicit null.
  return { source, now: f.configuration.now, maximumAgeSeconds, futureToleranceSeconds: 2 } as unknown as RemainderFundingOptions;
}

export function signerOptions(f: Fixture, observation = fundingOptions(f)) {
  return { observation, loadPoolSigner: f.financial.loadPoolSigner };
}

export function executionOptions(f: Fixture): RemainderExecutionDependencies {
  const financial = { ...f.financial, maximumAgeSeconds: null, futureToleranceSeconds: 2 };
  return { ...f.executionDependencies, source: f.source, fetcher: f.fetcher, construction,
    financial: financial as unknown as NonNullable<RemainderExecutionDependencies["financial"]> };
}

export function record(value: unknown): Data {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("fixture expected a record");
  return value as Data;
}

export function explicitNull(receipt: Data, name: string) {
  equal(Object.hasOwn(receipt, name), true);
  equal(receipt[name] === null, true);
}

export async function expectCustodyFailure(call: () => Promise<unknown>, code: string, status = 503) {
  try { await call(); }
  catch (error) {
    if (!(error instanceof CustodyError)) throw error;
    equal({ code: error.code, message: error.message, status: error.status }, { code, message: code, status });
    return;
  }
  throw Error(`expected CustodyError ${code} (${status})`);
}

export function effects(f: Fixture) {
  const { writes, signer, transport } = f.counters;
  return { writes, signer, transport };
}

// Only the historical reader fixture treats null rows as already persisted. The
// positive execution test instead asserts actual writes and readback from the unchanged fixture.
// This port does not model PostgreSQL JSONB hashing; the mock snapshot hash is opaque.
export function historicalNullableClient(f: Fixture, alter?: (name: string, data: Data) => void): Client {
  return { async rpc(name, args) {
    const reply = await f.client.rpc(name, args);
    if (reply.error !== null) return reply;
    if (name === "d1_load_remainder_submission_attempt") {
      const data = record(reply.data);
      record(data.attempt).expires_at = null;
      alter?.(name, data);
    }
    if (name === "d1_load_remainder_financial_observation") {
      const data = record(reply.data), body = record(record(data.observation).snapshot), funding = record(body.funding);
      body.expiresAt = null;
      funding.expiresAt = null;
      funding.maximumAgeSeconds = null;
      alter?.(name, data);
    }
    return reply;
  } };
}

// Keep the original transaction and acquisition bytes fixed. Ingest an empty
// newer head via both public page writers before testing a future account anchor.
export async function futureHeadSource(f: Fixture, offset: number): Promise<RemainderFundingOptions["source"]> {
  const discovery = new DiscoveryDatabase(f.client, namespace, admin);
  const state = await discovery.loadState(), previous = state.checkpoint;
  if (previous === null) throw Error("fixture expected a discovery checkpoint");
  const account = await f.source.readAccountAtCheckpoint({ pool, firstLedger: state.first_ledger, checkpoint: previous });
  const head = { through_ledger: previous.through_ledger + 1, ledger_hash: "4".repeat(64), closed_at: cutoff + offset };
  const advanced = await ingestDiscoveryPage(discovery, { async readPage(context) {
    const page = await f.source.readPage(context);
    return { ...page, page: { ...page.page, ...head } };
  } });
  const history = await ingestTransactionPage(new TransactionHistoryDatabase(f.client, namespace, admin, pool, "TESTNET"), f.source);
  equal([advanced.completeAtAnchor, history.completeAtAnchor], [true, true]);
  return { async readAccountAtCheckpoint(context) {
    equal(context.checkpoint, advanced.anchor);
    f.counters.account++;
    return { ...structuredClone(account), anchor: { sequence: head.through_ledger, hash: head.ledger_hash, closedAt: head.closed_at } };
  } };
}
