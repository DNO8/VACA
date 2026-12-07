import assert from "node:assert/strict";
import { createVideoAutoRuntime, VIDEO_AUTO_SCOPE } from "../../functions/d1-custody/deployment-runtime.ts";
import { actor, binding, fixture, initial, operationsPath, otherToken, page, pool, root, route, saved, token } from "../fixtures/deployment-automatic-issuance.ts";

const mountRoots = [root, "https://offline.invalid/d1-custody"];
const issuanceRoutes = mountRoots.map(base => base + "/internal-issuance-tick");
const auth = { "x-d1-issuance-token": token };
const post = (url = route, headers: HeadersInit = auth, body = "{}") => new Request(url, { method: "POST", headers, body });
async function expect(response: Response, status: number, body: object, headers: Record<string, string> = {}) {
  assert.equal(response.status, status);
  assert.equal(await response.text(), JSON.stringify(body));
  assert.deepEqual(Object.fromEntries(response.headers), { "content-type": "application/json", ...headers });
}
const closed = { "cache-control": "no-store" };
function unchanged(f: ReturnType<typeof fixture>, events: unknown[] = []) {
  assert.deepEqual(f.events, events);
  assert.deepEqual(f.backend.state, initial);
}

Deno.test("default, incomplete or invalid issuance binding stays inert without disabling A", async () => {
  for (const values of [
    { D1_AUTOMATIC_ISSUANCE_ENABLED: undefined }, { D1_AUTOMATIC_ISSUANCE_ENABLED: "false" },
    { D1_AUTOMATIC_ISSUANCE_ENABLED: "invalid" }, { D1_ISSUANCE_SERVICE_ACTOR: undefined },
    { D1_ISSUANCE_TRIGGER_TOKEN: undefined }, { D1_ISSUANCE_TRIGGER_TOKEN: "malformed" },
    { D1_ISSUANCE_SERVICE_ACTOR: pool }, { D1_REFUND_SERVICE_ACTOR: actor }, { D1_REFUND_TICK_TOKEN: token },
  ]) {
    const f = fixture(values);
    await expect(await f.handler(post()), 503, { error: "issuance_tick_unavailable" }, closed);
    await expect(await f.handler(post(root + "/issue")), 400, { error: "invalid_request" }, closed);
    unchanged(f);
  }
  const f = fixture({}, "D1_NAMESPACE"); // Valid primary host at startup; issuance reader sees another binding.
  await expect(await f.handler(post()), 503, { error: "issuance_tick_unavailable" }, closed);
  unchanged(f);
});

Deno.test("only the two exact primary A issuance mount paths are owned by the tick", async () => {
  for (const prefix of mountRoots) {
    const f = fixture();
    for (const path of [prefix + "/internal-issuance-tick/", prefix + "/internal-issuance-tick-extra",
      prefix + "/%69nternal-issuance-tick", prefix + "//internal-issuance-tick",
      "https://offline.invalid/internal-issuance-tick"]) {
      await expect(await f.handler(post(path)), 404, { error: "not_found" });
      unchanged(f);
    }
    await expect(await f.handler(post(prefix + "/video-auto/internal-issuance-tick")), 404, { error: "not_found" }, closed);
    const b = createVideoAutoRuntime(f.dependencies);
    await expect(await b(post(prefix + "/internal-issuance-tick")), 404, { error: "not_found" });
    assert(!f.reads.some(name => /^D1_VIDEO_AUTO_(AUTOMATIC_ISSUANCE|ISSUANCE_)/.test(name)));
    unchanged(f);
  }
});

Deno.test("both issuance mounts reject methods, unrelated or duplicate auth, and caller-supplied inputs before work", async () => {
  for (const issuanceRoute of issuanceRoutes) {
    const f = fixture();
    await expect(await f.handler(new Request(issuanceRoute, { headers: auth })), 405,
      { error: "method_not_allowed" }, { ...closed, allow: "POST" });
    unchanged(f);
    for (const headers of [{}, { authorization: `Bearer ${token}` }, { "x-d1-refund-token": token },
      { "x-d1-issuance-token": otherToken }, new Headers(Object.entries(auth).concat(Object.entries(auth)))]) {
      await expect(await f.handler(post(issuanceRoute, headers as HeadersInit)), 401, { error: "unauthorized" }, closed);
      unchanged(f);
    }
    for (const url of [issuanceRoute + "?", issuanceRoute + "?actor=override", issuanceRoute + "#"]) {
      await expect(await f.handler(post(url)), 400, { error: "invalid_request" }, closed);
      unchanged(f);
    }
    for (const body of ["", "[]", "{}{}", '{"namespace":"override"}', '{"operation_id":"1"}', '{"afterRequestId":null}']) {
      await expect(await f.handler(post(issuanceRoute, auth, body)), 400, { error: "invalid_request" }, closed);
      unchanged(f);
    }
    await expect(await f.handler(post(issuanceRoute, auth, " ".repeat(1023) + "{}")), 413, { error: "request_too_large" }, closed);
    unchanged(f);
  }
});

Deno.test("both authenticated primary mounts commit one observer scan, select idle, and only acknowledge", async () => {
  for (const issuanceRoute of issuanceRoutes) {
    const f = fixture();
    unchanged(f);
    await expect(await f.handler(post(issuanceRoute, auth, " \t{ }\n")), 200, { ok: true }, closed);
    assert.deepEqual(f.backend.state, saved);
    assert.deepEqual(f.events, [["d1_load_issuance_observer", binding], ["horizon", "/ledgers?limit=1&order=desc"],
      ["horizon", "/"], ["horizon", operationsPath], ["d1_commit_issuance_observer_page", { ...binding, p_version: "0", p_page: page }],
      ["d1_select_issuance_observer_work", binding]]);
  }
});

Deno.test("live scope denial or mismatched observer binding stops before provider, work and key access", async () => {
  for (const deny of [true, false]) {
    const f = fixture();
    f.backend.deny = deny;
    if (!deny) f.backend.state = { ...initial, pool: VIDEO_AUTO_SCOPE.pool };
    const before = structuredClone(f.backend.state);
    await expect(await f.handler(post()), 503, { error: "issuance_tick_unavailable" }, closed);
    assert.deepEqual(f.events, [["d1_load_issuance_observer", binding]]);
    assert.deepEqual(f.backend.state, before);
  }
});

Deno.test("valid or invalid issuance config does not change A manual, B config or either refund tick", async () => {
  for (const values of [{}, { D1_ISSUANCE_TRIGGER_TOKEN: "invalid" }]) {
    const f = fixture(values);
    await expect(await f.handler(post(root + "/issue")), 400, { error: "invalid_request" }, closed);
    await expect(await f.handler(new Request(root + "/video-auto/config")), 200,
      { network: "TESTNET", pool_public_key: VIDEO_AUTO_SCOPE.pool, donation_ttl_seconds: 300 },
      { ...closed, "access-control-allow-origin": "*" });
    for (const base of [root, root + "/video-auto"]) {
      await expect(await f.handler(post(base + "/internal-refund-tick")), 503, { error: "refund_tick_unavailable" }, closed);
    }
    unchanged(f);
  }
});
