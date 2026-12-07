import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import { createDeploymentRuntime, createVideoAutoRuntime, VIDEO_AUTO_SCOPE as B } from "../../functions/d1-custody/deployment-runtime.ts";
import { createIndependentCustodyRouter } from "../../functions/d1-custody/deployment-routing.ts";

const pool = "GBJU5J6F2L6XXPTYADYS6NIPAP6RAJBN7SAXJDAOWIFSPEWFSCASEIXN";
const ns = "5a08ccd6-b4ba-4b31-adc9-fe3e57a6bda7", floor = 5676563;
const actor = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 42));
const token = Buffer.alloc(32, 43).toString("base64url"), other = Buffer.alloc(32, 44).toString("base64url");
const root = "https://offline.invalid/functions/v1/d1-custody", path = "/internal-issuance-tick";
const load = "d1_load_issuance_observer", commit = "d1_commit_issuance_observer_page", select = "d1_select_issuance_observer_work";
const bind = { p_actor: actor, p_namespace: ns, p_pool: pool };
const head = "/ledgers?limit=1&order=desc", ops = `/accounts/${pool}/operations?order=asc&limit=50&include_failed=false&cursor=0`;
const anchor = { through_ledger: floor, ledger_hash: "a".repeat(64), closed_at: 1700000000 };
const page = { revision: 1, from_cursor: "0", to_cursor: "0", ...anchor, complete: true, records: [] };
const scan = [load, head, "/", ops, commit], full = [...scan, select];
const auth = { "x-d1-issuance-token": token };
const post = (p = path, body = "{}", headers: HeadersInit = auth) => new Request(root + p, { method: "POST", headers, body });
const unavailable = "issuance_tick_unavailable";
async function expect(r: Response, status: number, error?: string) {
  assert.equal(r.status, status);
  assert.equal(await r.text(), JSON.stringify(error ? { error } : { ok: true }));
  if (status === 405) assert.equal(r.headers.get("allow"), "POST");
}
type Args = Record<string, unknown>;
function rig(settings: Record<string, string | undefined> = {}, drift = false) {
  const env: Record<string, string | undefined> = { D1_NAMESPACE: ns, D1_POOL_PUBLIC_KEY: pool, D1_FIRST_LEDGER: String(floor),
    SUPABASE_URL: "https://tgqxxnldwiqisopiclmk.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "synthetic-only",
    D1_AUTOMATIC_ISSUANCE_ENABLED: "true", D1_ISSUANCE_SERVICE_ACTOR: actor, D1_ISSUANCE_TRIGGER_TOKEN: token,
    D1_VIDEO_AUTO_ENABLED: "true", D1_VIDEO_AUTO_NAMESPACE: B.namespace, D1_VIDEO_AUTO_POOL_PUBLIC_KEY: B.pool,
    D1_VIDEO_AUTO_FIRST_LEDGER: String(B.firstLedger), D1_VIDEO_AUTO_OPERATING_FUNDER: actor,
    D1_VIDEO_AUTO_OPERATING_OPERATION_ID: String((BigInt(B.firstLedger + 1) << 32n) + 4097n),
    D1_VIDEO_AUTO_AUTOMATIC_ISSUANCE_ENABLED: "true", D1_VIDEO_AUTO_ISSUANCE_SERVICE_ACTOR: actor,
    D1_VIDEO_AUTO_ISSUANCE_TRIGGER_TOKEN: token, ...settings };
  const calls: string[] = [], reads: string[] = [], args: Args[] = [];
  const c = { version: 0, status: "idle", fault: "", revoked: false };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  function state() { return { kind: "d1_issuance_observer_state", revision: 1, actor, namespace: ns, pool,
    first_ledger: floor, version: String(c.version), cursor: "0", coverage_complete: !!c.version,
    checkpoint: c.version ? { ...anchor, cursor: "0" } : null }; }
  const ok = (data: unknown) => ({ data, error: null });
  const client = { async rpc(name: string, a: Args) {
    calls.push(name); args.push(structuredClone(a));
    if (name === load) { if (c.fault === "load") throw Error("transport"); return ok(state()); }
    if (name === commit) {
      if (c.fault === "pause") { entered.resolve(); await release.promise; }
      if (c.revoked) return { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };
      assert.equal(a.p_version, String(c.version)); c.version++;
      return c.fault === "lost" ? ok(null) : ok(state());
    }
    if (name === select) return ok({ kind: "d1_issuance_observer_work", revision: 1, status: c.status, work: null });
    throw Error("unexpected rpc");
  } };
  const deps = { clientFactory: () => client, now: () => anchor.closed_at,
    getEnv(n: string) { const again = reads.includes(n); reads.push(n);
      if (/SEED|D1_.*SECRET/.test(n)) calls.push("signer");
      return drift && again && n === "D1_NAMESPACE" ? B.namespace : env[n]; },
    fetcher: (async (url: string, init: RequestInit) => {
      const u = new URL(String(url)), p = u.pathname + u.search; calls.push(p);
      assert.equal(u.origin, "https://horizon-testnet.stellar.org"); assert.equal(init?.method, "GET");
      if (p === "/") return Response.json({ network_passphrase: "Test SDF Network ; September 2015",
        history_elder_ledger: floor, history_latest_ledger: floor });
      assert.ok(p === head || p === ops);
      return Response.json({ _embedded: { records: p === ops ? [] :
        [{ sequence: floor, hash: anchor.ledger_hash, closed_at: "2023-11-14T22:13:20Z" }] } });
    }) as typeof fetch };
  const a = createDeploymentRuntime(deps), b = createVideoAutoRuntime(deps);
  const handle = createIndependentCustodyRouter(() => a, () => b);
  return { env, c, calls, args, reads, client, handle, b, entered, release };
}
const commitArgs = (v: number) => ({ ...bind, p_version: String(v), p_page: page });
Deno.test("only canonical A accepts the captured issuance capability", async () => {
  const f = rig(), n = f.reads.length;
  f.env.D1_ISSUANCE_TRIGGER_TOKEN = other; f.env.D1_ISSUANCE_SERVICE_ACTOR = B.pool;
  f.client.rpc = async () => { f.calls.push("replacement"); throw Error("replaced"); };
  for (const p of ["/unknown", "/nested" + path, "/%69nternal-issuance-tick", path + "/",
    "/video-auto" + path, "/video%2Dauto" + path]) await expect(await f.handle(post(p)), 404, "not_found");
  await expect(await f.b(post()), 404, "not_found");
  await expect(await f.handle(new Request(root + path)), 405, "method_not_allowed");
  for (const h of [new Headers(), new Headers({ "x-d1-refund-token": token }), new Headers({ authorization: `Bearer ${token}` }),
    new Headers({ "x-d1-issuance-token": other }), new Headers([...Object.entries(auth), ...Object.entries(auth)] as [string,string][])])
    await expect(await f.handle(post(path, "{}", h)), 401, "unauthorized");
  for (const p of [path + "?", path + "?request_id=x"]) await expect(await f.handle(post(p)), 400, "invalid_request");
  for (const k of ["actor","namespace","pool","request_id","incident_id","transaction_hash","operation_id","cursor","proof"])
    await expect(await f.handle(post(path, JSON.stringify({ [k]: "caller" }))), 400, "invalid_request");
  assert.deepEqual(f.calls, []); assert.equal(f.c.version, 0);
  await expect(await f.handle(post()), 200);
  assert.deepEqual(f.calls, full); assert.deepEqual(f.args, [bind, commitArgs(0), bind]);
  assert.equal(f.c.version, 1); assert.equal(f.reads.length, n);
});
Deno.test("inert issuance cannot consume privileges or take down independent routes", async () => {
  for (const [settings, drift] of [
    [{ D1_AUTOMATIC_ISSUANCE_ENABLED: undefined }, false], [{ D1_REFUND_TICK_TOKEN: token }, false],
    [{ D1_ISSUANCE_SERVICE_ACTOR: pool }, false], [{}, true],
  ] as const) {
    const f = rig(settings, drift);
    await expect(await f.handle(post()), 503, unavailable);
    if ("D1_AUTOMATIC_ISSUANCE_ENABLED" in settings) assert.ok(!f.reads.includes("D1_ISSUANCE_TRIGGER_TOKEN"));
    assert.ok(!f.reads.some(n => /^D1_VIDEO_AUTO_(AUTOMATIC_ISSUANCE|ISSUANCE_)/.test(n)));
    for (const [prefix, expected] of [["", pool], ["/video-auto", B.pool]]) {
      const r = await f.handle(new Request(root + prefix + "/config"));
      assert.equal(r.status, 200); assert.deepEqual(await r.json(), { network: "TESTNET", pool_public_key: expected, donation_ttl_seconds: 300 });
      await expect(await f.handle(post(prefix + "/issue")), 400, "invalid_request");
      await expect(await f.handle(post(prefix + "/internal-refund-tick")), 503, "refund_tick_unavailable");
    }
    assert.deepEqual(f.calls, []); assert.equal(f.c.version, 0);
  }
});
Deno.test("held turn stops after selection; ambiguous scan resumes from durable version", async () => {
  for (const fault of ["load", "lost", "pause"]) {
    const f = rig(); f.c.fault = fault;
    const turn = f.handle(post());
    if (fault === "pause") {
      // A premature response must fail the test rather than count as a revocation.
      await Promise.race([f.entered.promise, Promise.resolve(turn).then(() => { throw Error("no pending CAS"); })]);
      f.c.revoked = true; f.release.resolve();
    }
    await expect(await turn, 503, unavailable);
    const v = fault === "lost" ? 1 : 0;
    assert.equal(f.c.version, v); assert.deepEqual(f.calls, fault === "load" ? [load] : scan);
    assert.deepEqual(f.args, fault === "load" ? [bind] : [bind, commitArgs(0)]);
    f.calls.length = f.args.length = 0; f.c.fault = ""; f.c.revoked = false; f.c.status = "held";
    await expect(await f.handle(post()), 200);
    assert.deepEqual(f.calls, full); assert.deepEqual(f.args, [bind, commitArgs(v), bind]);
    assert.equal(f.c.version, v + 1);
  }
});
