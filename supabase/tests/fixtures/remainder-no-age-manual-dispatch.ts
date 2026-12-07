import { Networks } from "@stellar/stellar-sdk";
import type { DiscoveryCheckpoint } from "../../functions/d1-custody/discovery-source.ts";
import { createCustodyDeploymentHost, type DeploymentHostDependencies } from "../../functions/d1-custody/deployment-host.ts";
import { admin, automaticFixture, closedAt, cutoff, equal, namespace, pool, poolKey, requestId } from "./automatic-refund.ts";
import { beneficiary, donor, team } from "./initial-financial-authorization.ts";

const LANE = { REMAINDER: "remainder", FULL_GROSS: "full_gross" } as const;
type Lane = (typeof LANE)[keyof typeof LANE];
interface Options {
  readonly lane?: Lane;
  readonly expireAfterRemainderClaim?: boolean;
}

type HostClient = DeploymentHostDependencies["client"];
type HostRpcError = NonNullable<Awaited<ReturnType<HostClient["rpc"]>>["error"]>;

function isHostRpcError(value: unknown): value is HostRpcError {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    "message" in value && typeof value.message === "string" &&
    (!("code" in value) || typeof value.code === "string");
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("expected a fixture RPC object");
  return Object.fromEntries(Object.entries(value));
}

function text(value: unknown): string {
  if (typeof value !== "string") throw Error("expected fixture text");
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw Error("expected a fixture integer");
  return value;
}

function checkpoint(value: unknown): DiscoveryCheckpoint {
  const cp = record(value);
  return { cursor: text(cp.cursor), through_ledger: integer(cp.through_ledger), ledger_hash: text(cp.ledger_hash), closed_at: integer(cp.closed_at) };
}

function decimalAmount(stroops: string): string {
  const n = BigInt(stroops);
  return `${n / 10_000_000n}.${(n % 10_000_000n).toString().padStart(7, "0")}`;
}

function horizonDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

/** Only the external RPC model, clock, key loader and provider wire are synthetic.
 * The host constructs its actual HorizonDiscoverySource and both manual runtimes. */
export async function manualDispatchFixture(options: Options = {}) {
  const remainder = (options.lane ?? LANE.REMAINDER) === LANE.REMAINDER;
  const f = await automaticFixture(false, remainder, !remainder);
  f.control.saveRemainderCandidate = remainder;
  f.control.executeRemainder = remainder;
  f.control.executeRefund = !remainder;
  const requestArgs = { p_request_id: requestId, p_authorized_by: admin };
  async function readRpc(name: string, args: Record<string, unknown> = requestArgs) {
    const reply = await f.client.rpc(name, args);
    equal(reply.error, null);
    return record(reply.data);
  }

  const history = await readRpc("d1_load_transaction_history_state", { p_namespace: namespace, p_authorized_by: admin });
  const firstLedger = integer(history.first_ledger);
  const income = checkpoint(record(history.income_state).checkpoint), transactions = checkpoint(history.checkpoint);
  // Materialize the existing normalized fixture as Horizon wire bytes once. This
  // method is NOT given to the host; real Horizon parsing and checkpoint checks
  // must reconstruct the observation on every account read.
  const observed = await f.source.readAccountAtCheckpoint({ pool, firstLedger, checkpoint: income });
  equal(observed.anchor, { sequence: income.through_ledger, hash: income.ledger_hash, closedAt: income.closed_at });
  const head = { sequence: observed.anchor.sequence, hash: observed.anchor.hash, closed_at: horizonDate(observed.anchor.closedAt),
    base_fee_in_stroops: Number(observed.baseFee), base_reserve_in_stroops: Number(observed.baseReserve) };
  const liabilities = (balance: string, selling: string) => ({
    balance: decimalAmount(balance), selling_liabilities: decimalAmount(selling), buying_liabilities: "0.0000000",
  });
  const account = { id: pool, account_id: pool, sequence: observed.sequence, last_modified_ledger: observed.lastModifiedLedger,
    ...observed.account, signers: [{ type: "ed25519_public_key", key: pool, weight: 1 }],
    thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 }, balances: [
      { asset_type: "native", ...liabilities(observed.native.balance, observed.native.sellingLiabilities) },
      ...observed.issuedBalances.map(b => ({ asset_type: b.code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
        asset_code: b.code, asset_issuer: b.issuer, is_authorized: true, ...liabilities(b.balance, b.sellingLiabilities) })),
    ] };

  const original = record((await readRpc("d1_load_unsigned_transaction")).transaction);
  const preparation = record(record(record(original.reservation).intent).preparation_input);
  const payment = record(preparation.payment), request = record(preparation.request);
  equal([preparation.confirmed_at, original.deadline, request.deadline, request.beneficiary], [closedAt, horizonDate(cutoff), horizonDate(cutoff), beneficiary]);
  equal([payment.donor, payment.amount, payment.asset], [donor, "10.0000000", { type: "native" }]);
  equal([request.amount, request.asset], ["1.0000000", { type: "native" }]);
  const donation = { paymentOperationId: text(payment.operation_id), paymentTransactionHash: text(payment.transaction_hash),
    donor, asset: { type: "native" } as const, grossAmount: "10.0000000" };
  const creditList = await readRpc("d1_list_operating_credits", {
    p_namespace: namespace, p_authorized_by: admin, p_after: "0", p_limit: 100,
  });
  const credits: unknown = creditList.receipts;
  if (!Array.isArray(credits) || credits.length !== 1) throw Error("expected one fixture operating credit");
  const creation = record(record(credits[0]).observation);
  equal(creation.funder, team);
  const creationOperationId = text(creation.operationId);
  const issuance = record(record((await readRpc("d1_load_issuance_outcome")).outcome).observed_outcome);
  const balanceId = text(issuance.claimableBalanceId);
  const deadline = text(original.deadline);
  const claimable = { id: balanceId, asset: "native", amount: request.amount, last_modified_ledger: 11,
    claimants: [{ destination: beneficiary, predicate: { abs_before: deadline } },
      { destination: pool, predicate: { not: { abs_before: deadline } } }] };

  const wire = { gets: [] as string[], posts: [] as string[], faults: [] as string[] };
  const operationTail = `/accounts/${pool}/operations?order=asc&limit=50&include_failed=false&cursor=${income.cursor}`;
  const transactionTail = `/accounts/${pool}/transactions?order=asc&include_failed=true&limit=100&cursor=${transactions.cursor}`;
  const beneficiaryPage = `/accounts/${beneficiary}/transactions?order=asc&include_failed=true&limit=100&cursor=${(BigInt(firstLedger) << 32n) - 4096n}`;
  const fetcher: typeof fetch = async (input, init) => {
    try {
      const url = new URL(String(input)), path = url.pathname + url.search;
      equal(url.origin, "https://horizon-testnet.stellar.org");
      if (!init || !("method" in init) || !("signal" in init) || !(init.signal instanceof AbortSignal) || init.signal.aborted) {
        throw Error("expected bounded Horizon request");
      }
      equal("redirect" in init ? init.redirect : undefined, "error");
      equal("credentials" in init ? init.credentials : undefined, "omit");
      if (init.method === "POST") {
        equal(path, "/transactions");
        const body = "body" in init ? init.body : undefined;
        const xdr = new URLSearchParams(text(body)).get("tx");
        wire.posts.push(text(xdr));
        return await f.fetcher(input, init); // Existing verified SDK signature/body and exact persisted-XDR/POST binding.
      }
      equal(init.method, "GET");
      wire.gets.push(path);
      if (path === "/") return Response.json({ network_passphrase: Networks.TESTNET, history_elder_ledger: firstLedger, history_latest_ledger: head.sequence });
      if (path === "/ledgers?limit=1&order=desc") return Response.json({ _embedded: { records: [head] } });
      if (path === `/ledgers/${head.sequence}`) return Response.json(head);
      if (path === `/accounts/${pool}`) return Response.json(account);
      // Both modeled pool streams have complete immutable prefixes at this head;
      // there are no operations/transactions *after* their saved cursors yet.
      if (path === operationTail || path === transactionTail) return Response.json({ _embedded: { records: [] } });
      if (remainder && (path === beneficiaryPage || path === "/ledgers/12")) return await f.fetcher(input, init);
      if (!remainder && path === `/claimable_balances/${balanceId}`) return Response.json(claimable);
      throw Error(`unexpected fixture Horizon GET ${path}`);
    } catch (error) {
      wire.faults.push(String(error));
      throw error;
    }
  };

  let secrets = 0;
  const client: HostClient = { async rpc(name, args) {
    const { data, error }: { data: unknown; error: unknown } = await f.client.rpc(name, args);
    if (error !== null && !isHostRpcError(error)) throw Error("unexpected fixture RPC error shape");
    if (options.expireAfterRemainderClaim && name === "d1_claim_remainder_submission_attempt" && error === null) {
      // The positive claim has already been saved. Advance only this fixture's
      // clock at its ACK, to equality with the real host's now()+60 XDR bound.
      f.control.now = cutoff + 60;
    }
    return { data, error };
  } };
  const host = createCustodyDeploymentHost({ client, pool, namespace, firstLedger, creationOperationId, teamFunders: [team],
    now: f.configuration.now, fetcher, readSecret(requested) { equal(requested, pool); secrets++; return poolKey.secret(); } });
  const effects = () => ({ writes: f.counters.writes, keys: secrets, posts: wire.posts.length, gets: wire.gets.length });
  const writes = () => f.calls.filter(n => n.startsWith("d1_record_") || n.startsWith("d1_claim_"));
  f.calls.length = 0; // Don't count read-only setup inspection as host work.
  return { host, control: f.control, stored: f.stored, calls: f.calls, readRpc, effects, writes, wire, donation, deadline, balanceId,
    operationTail, transactionTail, beneficiaryPage };
}
