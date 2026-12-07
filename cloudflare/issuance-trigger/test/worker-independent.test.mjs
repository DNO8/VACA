import assert from 'node:assert/strict';
import test from 'node:test';
import { createIssuanceWorker } from '../src/worker.mjs';

const url = 'https://tgqxxnldwiqisopiclmk.supabase.co/functions/v1/d1-custody/internal-issuance-tick';
const jwt = 'mock.gateway.only', token = 'Q'.repeat(42) + 'A';
const env = Object.freeze({ ENABLED: 'true', ISSUANCE_TARGET_URL: url, ISSUANCE_GATEWAY_JWT: jwt, ISSUANCE_TOKEN: token });
const event = Object.freeze({ target: 'https://other.invalid', headers: { Authorization: 'caller' },
  body: '{"limit":99}', request_id: 'caller', cursor: 17, beneficiary: 'caller', limit: 99 });
const literal = '{"ok":true}';
const response = (body = literal, status = 200, type = 'application/json') =>
  new Response(body, { status, headers: { 'Content-Type': type } });
const next = () => new Promise(resolve => setImmediate(resolve));
const never = () => new Promise(() => {});
const error = () => new Error(`${jwt} ${token} ${url} ${event.body}`);
function fixture(answer = () => response()) {
  const calls = [], logs = [], slots = [], clears = [];
  const deps = {
    fetcher(...args) { calls.push(args); return answer(...args); },
    log(...args) { logs.push(args); },
    setTimer(fn, ms) { slots.push({ fn, ms }); return slots.length; },
    clearTimer(id) { clears.push(id); },
  };
  const worker = createIssuanceWorker(deps);
  for (const k of Object.keys(deps)) deps[k] = () => { throw error(); };
  return { worker, calls, logs, slots, clears, run: (e = env) => worker.scheduled(event, e) };
}
function phases(f, ...names) {
  assert.deepEqual(f.logs, names.map(name => [`issuance_tick ${name}`]));
}
function exact(f, index = 0, binding = env) {
  const [dest, { signal, ...init }] = f.calls[index];
  assert.equal(dest, url);
  assert.deepEqual(init, { method: 'POST', redirect: 'manual', body: '{}', headers: {
    Authorization: `Bearer ${binding.ISSUANCE_GATEWAY_JWT}`, 'Content-Type': 'application/json',
    'x-d1-issuance-token': binding.ISSUANCE_TOKEN } });
  assert.ok(signal instanceof AbortSignal);
  assert.equal(f.slots[index].ms, 25000);
  return signal;
}
test('S2/S5: reject before outbound work; enable and destination gate credential reads', async () => {
  const cases = [[{ ENABLED: false }, 'disabled'], [{ ENABLED: 'true ' }, 'disabled']];
  for (const value of [url + '?', url + '#', url + '?limit=0', url + '/', url + '\n',
    url.replace('.co/', '.co:443/'), url.replace('https://', 'https://user@'),
    url.replace('tgqxxnldwiqisopiclmk', 'refund-b'), url.replace('/internal-', '/video-auto/internal-'),
    url.replace('issuance', 'refund'), url.replace('functions', 'ignored/../functions')])
    cases.push([{ ISSUANCE_TARGET_URL: value }, 'invalid_configuration']);
  cases.push([{ ISSUANCE_TOKEN: token.slice(0, -1) + 'B' }, 'invalid_configuration'],
    [{ ISSUANCE_GATEWAY_JWT: 'mock..only' }, 'invalid_configuration']);
  for (const [change, phase] of cases) {
    const f = fixture(), touches = [];
    const early = 'ENABLED' in change || 'ISSUANCE_TARGET_URL' in change;
    await f.run(new Proxy({ ...env, ...change }, { get(o, k) {
      touches.push(k); return o[k];
    } }));
    if (early) assert.deepEqual(touches, 'ENABLED' in change ? ['ENABLED'] : ['ENABLED', 'ISSUANCE_TARGET_URL']);
    phases(f, phase); assert.deepEqual([f.calls, f.slots, f.clears], [[], [], []]);
    await f.run(); exact(f); phases(f, phase, 'acknowledged'); assert.deepEqual(f.clears, [1]);
    assert.equal(f.calls.length, 1);
  }
});
test('S5: public POST cannot enter scheduled path or consult configuration', async () => {
  const f = fixture(), reads = [];
  const r = await f.worker.fetch(new Request(url, { method: 'POST', body: event.body }),
    new Proxy(env, { get(o, k) { reads.push(k); return o[k]; } }));
  assert.equal(r.status, 404); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(await r.text(), ''); assert.deepEqual([reads, f.calls, f.slots, f.logs], [[], [], [], []]);
});
test('S2/S5: literal ACK only; failures, including rejected cancellation, have fixed logs', async () => {
  let canceled = 0;
  const rejected = new ReadableStream({ cancel() { canceled++; return Promise.reject(error()); } });
  const cases = [[() => response(), 'acknowledged'], [() => response(literal + '\n'), 'unacknowledged'],
    [() => response('{"ok":true,"cb":"observed"}'), 'unacknowledged'],
    [() => response(literal, 200, 'text/plain'), 'unacknowledged'],
    [() => Object.defineProperty(response(), 'redirected', { value: true }), 'unacknowledged'],
    [() => response(rejected, 403), 'unacknowledged'], [() => Promise.reject(error()), 'transport_error']];
  for (const [answer, phase] of cases) {
    const f = fixture(answer);
    assert.equal(await f.run(), undefined); await next();
    exact(f); phases(f, phase); assert.equal(f.calls.length, 1); assert.deepEqual(f.clears, [1]);
  }
  assert.equal(canceled, 1);
});
test('S7/S5: overlapping identities and deadlines are independent; late completion cannot retry', async () => {
  const finish = [], f = fixture(() => new Promise(resolve => finish.push(resolve)));
  const other = Object.freeze({ ...env, ISSUANCE_GATEWAY_JWT: 'second.mock.jwt', ISSUANCE_TOKEN: 'A'.repeat(43) });
  const a = f.run(), b = f.run(other);
  const sa = exact(f), sb = exact(f, 1, other);
  assert.notEqual(sa, sb); phases(f); assert.deepEqual(f.clears, []);
  f.slots[0].fn(); await a;
  assert.ok(sa.aborted); assert.equal(sb.aborted, false); assert.deepEqual(f.clears, [1]); phases(f, 'timeout');
  let lateCanceled = 0;
  finish[0](response(new ReadableStream({ cancel() { lateCanceled++; throw error(); } })));
  finish[1](response()); await b; await next(); assert.equal(lateCanceled, 1);
  const c = f.run(); const sc = exact(f, 2); assert.notEqual(sc, sa); assert.notEqual(sc, sb);
  assert.equal(sc.aborted, false); finish[2](response()); await c;
  phases(f, 'timeout', 'acknowledged', 'acknowledged'); assert.equal(f.calls.length, 3);
  assert.deepEqual(f.clears, [1, 2, 3]);
});
test('S7: ACK bytes without EOF stall; reader cancellation need not finish', async () => {
  let canceled = 0;
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(literal)); },
    cancel() { canceled++; return never(); } });
  const f = fixture(() => response(body)), p = f.run(), signal = exact(f);
  await next(); assert.ok(body.locked); phases(f); assert.deepEqual(f.clears, []);
  f.slots[0].fn(); await p; await next();
  assert.ok(signal.aborted); assert.equal(canceled, 1); assert.equal(body.locked, false);
  phases(f, 'timeout'); assert.equal(f.calls.length, 1); assert.deepEqual(f.clears, [1]);
});
