import assert from "node:assert/strict";
import { createAutomaticIssuanceHttp } from "../../functions/d1-custody/automatic-issuance-http.ts";

const url = "https://example.invalid/issuance-tick";
const header = "x-d1-issuance-token";
const token = "A".repeat(43);
const valid = { [header]: token };
const utf8 = new TextEncoder();
const unavailable = '{"error":"issuance_tick_unavailable"}';
const invalid = '{"error":"invalid_request"}';
const unauthorized = '{"error":"unauthorized"}';

type Handler = ReturnType<typeof createAutomaticIssuanceHttp>;
async function reply(response: Response, status: number, body: string) {
  assert.equal(response.status, status);
  assert.deepEqual(Object.fromEntries(response.headers), {
    "cache-control": "no-store", "content-type": "application/json",
    ...(status === 405 ? { allow: "POST" } : {}),
  });
  assert.equal(await response.text(), body);
}
async function noRead(handle: Handler, status: number, body: string, init: RequestInit, suffix = "") {
  let reads = 0;
  const request = new Request(url + suffix, { method: "POST", ...init });
  Object.defineProperty(request, "body", { get() { reads++; throw new Error("must not read"); } });
  await reply(await handle(request), status, body);
  assert.equal(reads, 0);
}
function post(body?: BodyInit) {
  return new Request(url, { method: "POST", headers: valid, body });
}
function stream(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  }, { highWaterMark: 0 });
}

Deno.test("missing or malformed capability stays inert without reading body or accessors", async () => {
  let access = 0, calls = 0;
  const runTick = async () => { calls++; };
  for (const config of [undefined, { token: "short", runTick }, {
    get token() { access++; return token; }, runTick,
  }]) {
    await noRead(createAutomaticIssuanceHttp(config), 503, unavailable, { headers: valid });
  }
  assert.equal(access, 0);
  assert.equal(calls, 0);
});

Deno.test("only POST and the dedicated canonical credential may reach the body", async () => {
  let calls = 0;
  const handle = createAutomaticIssuanceHttp({ token, runTick: async () => { calls++; } });
  await noRead(handle, 405, '{"error":"method_not_allowed"}', { method: "GET", headers: valid });
  const rejected: (HeadersInit | undefined)[] = [
    undefined, { Authorization: `Bearer ${token}`, apikey: token },
    { "x-d1-refund-token": token }, { [header]: "B" + token.slice(1) },
    { [header]: token.slice(1) + "B" }, { [header]: `${token}, ${token}` },
  ];
  for (const headers of rejected) await noRead(handle, 401, unauthorized, { headers });
  assert.equal(calls, 0);
});

Deno.test("authenticated caller cannot supply query, fragment, selectors or nonempty JSON", async () => {
  let calls = 0;
  const handle = createAutomaticIssuanceHttp({ token, runTick: async () => { calls++; } });
  for (const suffix of ["?cursor=caller", "?", "#proof"]) {
    await noRead(handle, 400, invalid, { headers: valid }, suffix);
  }
  for (const input of [undefined, "", "null", "[]", '"{}"', "{}{}", "{", "{}\u2028", "\ufeff{}",
    ...["identity", "actor", "namespace", "pool", "cursor", "requestId", "limit", "proof", "__proto__"].map(
      key => JSON.stringify({ [key]: "caller data" }),
    ), Uint8Array.of(123, 0xff, 125)]) {
    await reply(await handle(post(input)), 400, invalid);
  }
  const broken = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("private input")); } });
  await reply(await handle(post(broken)), 400, invalid);
  assert.equal(calls, 0);
});

Deno.test("streamed input uses a 1024-byte cap; exactly bounded empty JSON is accepted", async () => {
  let calls = 0;
  const handle = createAutomaticIssuanceHttp({ token, runTick: async () => { calls++; } });
  await reply(await handle(post(stream(utf8.encode("{"), utf8.encode(" ".repeat(1023) + "}")))),
    413, '{"error":"request_too_large"}');
  assert.equal(calls, 0);
  await reply(await handle(post(stream(utf8.encode("\t\n{"), utf8.encode(" ".repeat(1020) + "}")))),
    200, '{"ok":true}');
  assert.equal(calls, 1);
});

Deno.test("tick captures ports, passes no caller arguments and never serializes backend output", async () => {
  let calls = 0;
  const config = { token, runTick: async (...args: unknown[]) => {
    calls++;
    assert.deepEqual(args, []);
    return { toJSON() { throw new Error("private journal"); } };
  } };
  const handle = createAutomaticIssuanceHttp(config);
  config.token = "B" + token.slice(1);
  config.runTick = async () => { throw new Error("replacement must not execute"); };
  await noRead(handle, 401, unauthorized, { headers: { [header]: config.token } });
  assert.equal(calls, 0);
  await reply(await handle(post("{}")), 200, '{"ok":true}');
  assert.equal(calls, 1);
});

Deno.test("backend failure yields only the stable error and is never retried", async () => {
  let calls = 0;
  const handle = createAutomaticIssuanceHttp({ token, runTick: async () => {
    calls++;
    throw new Error("private backend diagnostic");
  } });
  await reply(await handle(post("{}")), 503, unavailable);
  assert.equal(calls, 1);
});
