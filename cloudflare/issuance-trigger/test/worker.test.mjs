import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import entry, { createIssuanceWorker } from '../src/worker.mjs';

// Public primary route pin; every call is mocked and both credentials are synthetic.
const path = '/functions/v1/d1-custody/internal-issuance-tick';
const url = `https://tgqxxnldwiqisopiclmk.supabase.co${path}`;
const jwt = 'c3ludGhldGlj.c3ludGhldGlj.c3ludGhldGlj';
const token = Buffer.alloc(32, 7).toString('base64url');
const config = Object.freeze({ ENABLED: 'true', ISSUANCE_TARGET_URL: url,
  ISSUANCE_GATEWAY_JWT: jwt, ISSUANCE_TOKEN: token });
const event = Object.freeze({ cron: '* * * * *', cursor: 'ignored', limit: 99, beneficiary: 'ignored' });
const ack = (body = '{"ok":true}', status = 200, type = 'application/json') =>
  new Response(body, { status, headers: { 'content-type': type } });

function fixture(fetch = () => ack()) {
  const reads = [], requests = [], timers = [], cleared = [], logs = [];
  const pending = new Map();
  const dependencies = {
    fetcher(...args) { requests.push(args); return fetch(...args); },
    log(...args) { logs.push(args); },
    setTimer(callback, ms) {
      const id = timers.length + 1;
      timers.push([id, ms]);
      pending.set(id, callback);
      return id;
    },
    clearTimer(id) { cleared.push(id); pending.delete(id); },
  };
  const worker = createIssuanceWorker(dependencies);
  function watch(values) {
    return new Proxy(Object.freeze(values), {
      get(source, name) { reads.push(name); return Reflect.get(source, name); },
    });
  }
  return { worker, dependencies, watch, reads, requests, timers, cleared, logs, pending,
    run: (values = config) => worker.scheduled(event, watch(values)),
    expire: (id = 1) => pending.get(id)(),
  };
}

const enableRead = ['ENABLED'];
const targetRead = [...enableRead, 'ISSUANCE_TARGET_URL'];
const allReads = [...targetRead, 'ISSUANCE_GATEWAY_JWT', 'ISSUANCE_TOKEN'];
const log = phase => [`issuance_tick ${phase}`];

function noAttempt(f, reads, phase) {
  assert.deepEqual(f.reads, reads);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.timers, []);
  assert.deepEqual(f.cleared, []);
  assert.equal(f.pending.size, 0);
  assert.deepEqual(f.logs, [log(phase)]);
}

function request([target, { signal, ...options }], aborted = false) {
  assert.equal(target, url);
  assert.deepEqual(options, {
    method: 'POST', redirect: 'manual', body: '{}',
    headers: { Authorization: `Bearer ${jwt}`, 'x-d1-issuance-token': token,
      'Content-Type': 'application/json' },
  });
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, aborted);
  return signal;
}

function oneAttempt(f, phase, aborted = false) {
  assert.deepEqual(f.reads, allReads);
  assert.equal(f.requests.length, 1);
  request(f.requests[0], aborted);
  assert.deepEqual(f.timers, [[1, 25000]]);
  assert.deepEqual(f.cleared, [1]);
  assert.equal(f.pending.size, 0);
  assert.deepEqual(f.logs, [log(phase)]);
}

test('shipped worker configuration does not install or enable a cron', () => {
  const file = new URL('../wrangler.jsonc', import.meta.url);
  assert.ok(existsSync(file), 'missing separate Wrangler configuration');
  const shipped = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(shipped.name, 'd1-issuance-trigger');
  assert.equal(shipped.main, 'src/worker.mjs');
  assert.equal(shipped.workers_dev, false);
  assert.equal(shipped.preview_urls, false);
  assert.deepEqual(shipped.triggers, { crons: [] });
  assert.deepEqual(shipped.vars, { ENABLED: 'false', ISSUANCE_TARGET_URL: '' });
  assert.equal(typeof entry.scheduled, 'function');
  assert.equal(typeof entry.fetch, 'function');
});

test('only string true can read a target or credentials', async () => {
  for (const ENABLED of [undefined, 'false', true, 'TRUE', ' true', 'true\n', 1]) {
    const f = fixture();
    await f.run({ ...config, ENABLED });
    noAttempt(f, enableRead, 'disabled');
  }
});

test('noncanonical and nonprimary targets fail before credentials or fetch', async () => {
  for (const target of ['', url.replace('https:', 'http:'), url.replace('https://', 'https://u:p@'),
    url.replace('https://', 'https://@'), `${url}?`, `${url}#`, `${url}?limit=99`, `${url}#a`,
    url.replace('.co/', '.co:443/'), url.replace('.co/', '.co./'), url.replace('.co/', '.co.evil.invalid/'),
    url.replace('tgqxxnldwiqisopiclmk', 'aaaaaaaaaaaaaaaaaaaa'), url.replace('.co/', '.CO/'),
    url.replace('functions', 'x/../functions'), url.replace('functions', '%2e/functions'),
    url.replace('functions', '%66unctions'), url.replace('co/functions', 'co\\functions'),
    url.replace('d1-custody/', 'd1-custody/video-auto/'),
    url.replace('issuance', 'refund'), `${url}/`, `${url}\n`, ` ${url}`]) {
    const f = fixture();
    await f.run({ ...config, ISSUANCE_TARGET_URL: target });
    noAttempt(f, targetRead, 'invalid_configuration');
  }
});

test('missing, malformed and noncanonical credentials fail closed', async () => {
  for (const [name, value] of [['ISSUANCE_GATEWAY_JWT', undefined], ['ISSUANCE_GATEWAY_JWT', 'one.two'],
    ['ISSUANCE_GATEWAY_JWT', `${jwt}\n`], ['ISSUANCE_GATEWAY_JWT', `Bearer ${jwt}`],
    ['ISSUANCE_TOKEN', undefined], ['ISSUANCE_TOKEN', `${token}=`],
    ['ISSUANCE_TOKEN', `${token.slice(0, -1)}x`], ['ISSUANCE_TOKEN', `${token}\n`]]) {
    const f = fixture();
    await f.run({ ...config, [name]: value });
    noAttempt(f, allReads, 'invalid_configuration');
  }
});

test('default public fetch cannot trigger a tick by method or path', async () => {
  const f = fixture();
  const env = f.watch(config);
  for (const worker of [entry, f.worker]) {
    for (const [method, pathname] of [['GET', '/'], ['POST', '/'], ['GET', path], ['POST', path],
      ['POST', `${path}?enable=true`], ['POST', '/scheduled'], ['PUT', path]]) {
      const response = await worker.fetch(new Request(`https://worker.invalid${pathname}`, { method }), env);
      assert.equal(response?.status, 404);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(await response.text(), '');
    }
  }
  for (const observed of [f.reads, f.requests, f.timers, f.cleared, f.logs]) assert.deepEqual(observed, []);
  assert.equal(f.pending.size, 0);
});

test('one captured POST with fixed empty body; exact 200 reply is only an acknowledgment', async () => {
  const streamed = () => ack(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{"ok":'));
    controller.enqueue(new TextEncoder().encode('true}'));
    controller.close();
  } }), 200, 'application/json; charset=utf-8');
  const f = fixture(streamed);
  for (const name of Object.keys(f.dependencies)) {
    f.dependencies[name] = () => assert.fail(`unexpected late ${name} lookup`);
  }
  assert.equal(await f.run(), undefined);
  oneAttempt(f, 'acknowledged');
});

test('non-200, redirect and unexpected or malformed bodies never acknowledge or retry', async () => {
  const redirected = Object.defineProperty(ack(), 'redirected', { value: true });
  const redirect = new Response(null, { status: 302, headers: { location: 'https://other.invalid/' } });
  for (const response of [ack(undefined, 201), ack(undefined, 503), redirect, redirected,
    ack(undefined, 200, 'text/plain'), ack(''), ack('{"ok":'), ack('{"ok":false}'),
    ack('{"ok":true,"cb":"not proof"}'), ack('{"ok":true} '), ack('{"ok":true}\n')]) {
    const f = fixture(() => response);
    await f.run();
    oneAttempt(f, 'unacknowledged');
  }
});

test('overflow cancels the response body without waiting for EOF or cancellation', async () => {
  let cancellations = 0;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(10000)); },
    cancel() { cancellations++; return new Promise(() => {}); },
  });
  const f = fixture(() => ack(body));
  await f.run();
  oneAttempt(f, 'unacknowledged');
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
});

test('transport errors are sanitized and only the next scheduled turn can try again', async () => {
  let count = 0;
  const f = fixture(() => {
    if (++count === 1) throw new Error(`opaque contents ${jwt} ${url}`);
    return ack();
  });
  await f.run();
  oneAttempt(f, 'transport_error');
  await f.run();
  assert.deepEqual(f.reads, [...allReads, ...allReads]);
  assert.equal(f.requests.length, 2);
  assert.notEqual(request(f.requests[0]), request(f.requests[1]));
  assert.deepEqual(f.timers, [[1, 25000], [2, 25000]]);
  assert.deepEqual(f.cleared, [1, 2]);
  assert.equal(f.pending.size, 0);
  assert.deepEqual(f.logs, [log('transport_error'), log('acknowledged')]);
});

test('deadline aborts a stalled fetch that ignores the signal, with no retry', async () => {
  const f = fixture(() => new Promise(() => {}));
  const turn = f.run();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(f.timers, [[1, 25000]]);
  f.expire();
  await turn;
  oneAttempt(f, 'timeout', true);
});

test('deadline remains active during body read and cancels the stalled stream', async () => {
  let cancellations = 0;
  const body = new ReadableStream({ cancel() { cancellations++; } });
  const f = fixture(() => ack(body));
  const turn = f.run();
  await Promise.resolve();
  assert.equal(body.locked, true);
  assert.deepEqual(f.logs, []);
  f.expire();
  await turn;
  oneAttempt(f, 'timeout', true);
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
});

test('overlapping turns each start independently and settle in either order', async () => {
  const finish = [];
  const f = fixture(() => new Promise(resolve => finish.push(resolve)));
  const first = f.run();
  const second = f.run();
  assert.deepEqual(f.reads, [...allReads, ...allReads]);
  assert.equal(f.requests.length, 2);
  assert.notEqual(request(f.requests[0]), request(f.requests[1]));
  assert.deepEqual(f.timers, [[1, 25000], [2, 25000]]);
  assert.deepEqual(f.logs, []);
  finish[1](ack());
  await second;
  assert.deepEqual(f.logs, [log('acknowledged')]);
  assert.deepEqual(f.cleared, [2]);
  assert.deepEqual([...f.pending.keys()], [1]);
  finish[0](ack(undefined, 503));
  await first;
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.logs, [log('acknowledged'), log('unacknowledged')]);
  assert.deepEqual(f.cleared, [2, 1]);
  assert.equal(f.pending.size, 0);
});
