import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { createDeploymentRuntime, createVideoAutoRuntime, DEPLOYED_SCOPE, VIDEO_AUTO_SCOPE } from "../../functions/d1-custody/deployment-runtime.ts";
import { createIndependentCustodyRouter } from "../../functions/d1-custody/deployment-routing.ts";

export const root = "https://offline.invalid/functions/v1/d1-custody";
export const route = root + "/internal-issuance-tick";
export const actor = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 21));
export const token = Buffer.alloc(32, 22).toString("base64url");
export const otherToken = Buffer.alloc(32, 23).toString("base64url");
export const { pool, namespace, firstLedger } = DEPLOYED_SCOPE;
export const binding = { p_actor: actor, p_namespace: namespace, p_pool: pool };
const clock = 1700000000;
const headPath = "/ledgers?limit=1&order=desc";
export const operationsPath = `/accounts/${pool}/operations?order=asc&limit=50&include_failed=false&cursor=0`;
export const page = { revision: 1, from_cursor: "0", to_cursor: "0", through_ledger: firstLedger,
  ledger_hash: "7".repeat(64), closed_at: clock, complete: true, records: [] };
export const initial = { kind: "d1_issuance_observer_state", revision: 1, actor, namespace, pool,
  first_ledger: firstLedger, version: "0", checkpoint: null, cursor: "0", coverage_complete: false };
export const saved = { ...initial, version: "1", coverage_complete: true, checkpoint: {
  cursor: "0", through_ledger: page.through_ledger, ledger_hash: page.ledger_hash, closed_at: page.closed_at,
} };

export function fixture(settings: Record<string, string | undefined> = {}, drift?: string) {
  const values: Record<string, string | undefined> = {
    SUPABASE_URL: DEPLOYED_SCOPE.url, SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-capability",
    D1_NAMESPACE: namespace, D1_POOL_PUBLIC_KEY: pool, D1_FIRST_LEDGER: String(firstLedger),
    D1_AUTOMATIC_ISSUANCE_ENABLED: "true", D1_ISSUANCE_SERVICE_ACTOR: actor, D1_ISSUANCE_TRIGGER_TOKEN: token,
    D1_VIDEO_AUTO_ENABLED: "true", D1_VIDEO_AUTO_NAMESPACE: VIDEO_AUTO_SCOPE.namespace,
    D1_VIDEO_AUTO_POOL_PUBLIC_KEY: VIDEO_AUTO_SCOPE.pool, D1_VIDEO_AUTO_FIRST_LEDGER: String(VIDEO_AUTO_SCOPE.firstLedger),
    D1_VIDEO_AUTO_OPERATING_FUNDER: DEPLOYED_SCOPE.funder,
    D1_VIDEO_AUTO_OPERATING_OPERATION_ID: String((BigInt(VIDEO_AUTO_SCOPE.firstLedger + 1) << 32n) + 4097n),
    D1_VIDEO_AUTO_AUTOMATIC_ISSUANCE_ENABLED: "true", D1_VIDEO_AUTO_ISSUANCE_SERVICE_ACTOR: actor,
    D1_VIDEO_AUTO_ISSUANCE_TRIGGER_TOKEN: token,
    ...settings,
  };
  const events: unknown[] = [], reads: string[] = [];
  const backend = { state: structuredClone(initial) as unknown, deny: false };
  const dependencies = {
    getEnv(name: string) {
      const repeated = reads.includes(name);
      reads.push(name);
      if (name.endsWith("_SEED") || /D1_.*SECRET/.test(name)) events.push(["key read", name]);
      if (name === drift && repeated) return VIDEO_AUTO_SCOPE.namespace;
      return values[name];
    },
    clientFactory(_url: string, _serviceKey: string) {
      return { async rpc(name: string, args: Record<string, unknown>) {
        events.push([name, args]);
        switch (name) {
          case "d1_load_issuance_observer": return backend.deny
            ? { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } }
            : { data: structuredClone(backend.state), error: null };
          case "d1_commit_issuance_observer_page":
            assert.deepEqual(args, { ...binding, p_version: "0", p_page: page });
            backend.state = structuredClone(saved);
            return { data: structuredClone(backend.state), error: null };
          case "d1_select_issuance_observer_work":
            return { data: { kind: "d1_issuance_observer_work", revision: 1, status: "idle", work: null }, error: null };
          default: throw new Error("unexpected RPC");
        }
      } };
    },
    fetcher: (async (url: string, init: RequestInit) => {
      const requested = new URL(url), path = requested.pathname + requested.search;
      events.push(["horizon", path]);
      assert.equal(requested.origin, "https://horizon-testnet.stellar.org");
      assert.equal(init.method, "GET");
      if (path === headPath) return Response.json({ _embedded: { records: [{ sequence: firstLedger,
        hash: page.ledger_hash, closed_at: "2023-11-14T22:13:20Z" }] } });
      if (path === "/") return Response.json({ network_passphrase: Networks.TESTNET,
        history_elder_ledger: firstLedger, history_latest_ledger: firstLedger });
      if (path === operationsPath) return Response.json({ _embedded: { records: [] } });
      throw new Error("unexpected provider call");
    }) as typeof fetch,
    now: () => clock,
  };
  const handler = createIndependentCustodyRouter(() => createDeploymentRuntime(dependencies),
    () => createVideoAutoRuntime(dependencies));
  return { handler, dependencies, events, reads, backend };
}
