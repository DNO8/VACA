import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createDeploymentRuntime, DEPLOYED_SCOPE, DEPLOYED_ORIGINAL_CONFIRMATION_POLICY } from "../../functions/d1-custody/deployment-runtime.ts";
import { createCustodyDeploymentHost } from "../../functions/d1-custody/deployment-host.ts";
import { createRefundAutomaticHttp } from "../../functions/d1-custody/refund-automatic-http.ts";
import { createRefundAutomaticPage } from "../../functions/d1-custody/refund-automatic-page.ts";
import { HorizonDiscoverySource } from "../../functions/d1-custody/discovery-source.ts";
import type { StartupStepRunner } from "../../functions/d1-custody/deployment-startup-diagnostics.ts";

const canonical = "/functions/v1/d1-custody/internal-refund-tick";
const short = "/d1-custody/internal-refund-tick";
const token = Buffer.alloc(32, 17).toString("base64url"); // Public synthetic capability.
const cursor = "00000000-0000-4000-8000-000000000001";
const validBody = '{"afterRequestId":null}';

function fixture(enabled = true) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let forbidden = 0;
  const fail = (): never => { forbidden++; throw new Error("financial/provider/secret access forbidden"); };
  const fetcher: typeof fetch = async () => fail();
  const now = () => Date.parse("2026-12-04T00:00:00.000Z") / 1000;
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    calls.push({ name, args });
    assert.equal(name, "d1_list_due_refund_originals");
    return { error: null, data: { kind: "d1_due_refund_originals", revision: 1,
      namespace: DEPLOYED_SCOPE.namespace, pool: DEPLOYED_SCOPE.pool, network: "TESTNET",
      dbObservedAt: "2026-12-04T00:00:00.000Z", requestIds: [], nextAfterRequestId: null } };
  } };
  const configuration = { namespace: DEPLOYED_SCOPE.namespace, pool: DEPLOYED_SCOPE.pool,
    actor: DEPLOYED_SCOPE.funder, network: "TESTNET" as const, maxBatchSize: 2, feePerOperationStroops: "100",
    transactionLifetimeSeconds: 60, financial: { maximumAgeSeconds: 15, futureToleranceSeconds: 0,
      loadPoolSigner: fail } };
  const page = createRefundAutomaticPage({ ...configuration, client, now, source: new HorizonDiscoverySource(fetcher), fetcher,
    originalConfirmationPolicy: DEPLOYED_ORIGINAL_CONFIRMATION_POLICY });
  const tick = createRefundAutomaticHttp(enabled ? { token, maxBatchSize: 2, runPage: after => page(after, 2) } : undefined);
  const env: Record<string, string> = { D1_POOL_PUBLIC_KEY: DEPLOYED_SCOPE.pool,
    D1_NAMESPACE: DEPLOYED_SCOPE.namespace, D1_FIRST_LEDGER: String(DEPLOYED_SCOPE.firstLedger),
    SUPABASE_URL: DEPLOYED_SCOPE.url, SUPABASE_SERVICE_ROLE_KEY: "synthetic-unit-service-key" };
  // The existing startup hook supplies an actual HTTP/page/reader chain, not a stub host.
  // The fixed deployed-pool secret is deliberately unavailable. This tests mounting,
  // not production configuration/key validation; automatic configuration stays disabled.
  const run: StartupStepRunner = <T>(step: Parameters<StartupStepRunner>[0], operation: () => T): T => {
    if (step === "automatic_handler") return tick as T;
    return operation();
  };
  const handler = createDeploymentRuntime({ getEnv: name => {
    if (name === "D1_POOL_SECRET_SEED" || name === "D1_REFUND_POOL_SECRET_KEY") return fail();
    return env[name];
  }, clientFactory: () => client, fetcher, now }, run);
  const base = createCustodyDeploymentHost({ client, ...DEPLOYED_SCOPE, teamFunders: [DEPLOYED_SCOPE.funder],
    fetcher, now, readSecret: fail }, null);
  return { handler, tick, base, calls, unchanged: () => assert.equal(forbidden, 0) };
}
function request(path: string, init: RequestInit = {}) {
  const method = init.method ?? "POST";
  return new Request("https://offline.invalid" + path, { ...init, method,
    headers: init.headers ?? { "x-d1-refund-token": token },
    body: method === "GET" || method === "HEAD" ? undefined : Object.hasOwn(init, "body") ? init.body : validBody });
}
async function response(value: Response, status: number, body: unknown) {
  assert.equal(value.status, status);
  assert.deepEqual(Object.fromEntries(value.headers), { "content-type": "application/json", "cache-control": "no-store",
    ...(status === 405 ? { allow: "POST" } : {}) });
  assert.equal(await value.text(), JSON.stringify(body));
}
for (const path of [canonical, short]) {
  Deno.test(`refund runtime mount ${path}: actual empty due page and cursor preservation`, async () => {
    for (const after of [null, cursor]) {
      const f = fixture(), r = request(path, { body: JSON.stringify({ afterRequestId: after }) });
      await response(await f.handler(r), 200, { processed: 0, held: 0, nextAfterRequestId: null });
      assert.deepEqual(f.calls, [{ name: "d1_list_due_refund_originals", args: {
        p_namespace: DEPLOYED_SCOPE.namespace, p_pool: DEPLOYED_SCOPE.pool, p_actor: DEPLOYED_SCOPE.funder,
        p_after_request_id: after, p_limit: 2 } }]);
      assert.equal(r.bodyUsed, true); f.unchanged();
    }
  });
  Deno.test(`refund runtime mount ${path}: canonical rejection precedence without effects`, async () => {
    const cases: { suffix?: string; init?: RequestInit; enabled?: boolean; status: number; error: string; read?: boolean }[] = [
      { init: { method: "GET" }, status: 405, error: "method_not_allowed" },
      ...["?", "?unexpected=1", "#", "#fragment"].map(suffix => ({ suffix, status: 400, error: "invalid_request" })),
      { enabled: false, init: { headers: {}, body: "invalid" }, status: 503, error: "refund_tick_unavailable" },
      { init: { headers: {}, body: "invalid" }, status: 401, error: "unauthorized" },
      { init: { headers: { "x-d1-refund-token": "bad" }, body: "invalid" }, status: 401, error: "unauthorized" },
      { init: { headers: [["x-d1-refund-token", token], ["x-d1-refund-token", token]] }, status: 401, error: "unauthorized" },
      { init: { body: null }, status: 400, error: "invalid_request" },
      { init: { body: "{}" }, status: 400, error: "invalid_request", read: true },
      { init: { body: '{"afterRequestId":null,"afterRequestId":null}' }, status: 400, error: "invalid_request", read: true },
      { init: { body: "x".repeat(1025) }, status: 413, error: "request_too_large", read: true },
    ];
    for (const c of cases) {
      const f = fixture(c.enabled ?? true), r = request(path + (c.suffix ?? ""), c.init);
      await response(await f.handler(r), c.status, { error: c.error });
      assert.equal(r.bodyUsed, c.read ?? false); assert.deepEqual(f.calls, []); f.unchanged();
    }
    for (const state of ["consumed", "locked"] as const) {
      const f = fixture(), r = request(path);
      if (state === "consumed") await r.text();
      const reader = state === "locked" ? r.body!.getReader() : undefined;
      try { await response(await f.handler(r), 400, { error: "invalid_request" }); }
      finally { reader?.releaseLock(); }
      assert.deepEqual(f.calls, []); f.unchanged();
    }
  });
}
Deno.test("refund runtime mount: inner HTTP contract remains canonical-only", async () => {
  const f = fixture(), r = request(short);
  await response(await f.tick(r), 404, { error: "not_found" });
  assert.equal(r.bodyUsed, false); assert.deepEqual(f.calls, []); f.unchanged();
});
Deno.test("refund runtime mount: unrelated manual requests still reach the unchanged base host", async () => {
  const f = fixture();
  for (const prefix of ["/functions/v1/d1-custody", "/d1-custody"]) {
    for (const name of ["refund", "refund-status", "refund-reconcile", "refund-remainder", "refund-remainder-status",
      "refund-remainder-reconcile", "issue", "prepare", "donor-payment-status"]) {
      const path = `${prefix}/${name}`;
      const actual = await f.handler(request(path, { body: "{}" }));
      const expected = await f.base(request(path, { body: "{}" }));
      assert.equal(actual.status, expected.status, path);
      assert.deepEqual(Object.fromEntries(actual.headers), Object.fromEntries(expected.headers), path);
      assert.equal(await actual.text(), await expected.text(), path);
    }
  }
  assert.deepEqual(f.calls, []); f.unchanged();
});
