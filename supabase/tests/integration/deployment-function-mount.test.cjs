const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const { resolve } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const canonical = '/functions/v1/d1-custody';
const mounted = '/d1-custody';
const routes = ['config', 'prepare', 'issue', 'reconcile', 'status', 'donor-payment-status',
  'refund', 'refund-status', 'refund-reconcile', 'refund-remainder',
  'refund-remainder-status', 'refund-remainder-reconcile', 'internal-refund-tick'];

async function fixture(disabled = false) {
  const source = readFileSync(resolve(__dirname, '../../functions/d1-custody/deployment-routing.ts'), 'utf8');
  const context = vm.createContext({ Request, Response, URL });
  const module = new vm.SourceTextModule(stripTypeScriptTypes(source), { context });
  await module.link(() => { throw new Error('Unexpected runtime dependency'); });
  await module.evaluate();
  const calls = [], factories = { A: 0, B: 0 };
  const handler = lane => async request => {
    calls.push({ lane, url: request.url, method: request.method,
      header: request.headers.get('x-probe'), body: [...new Uint8Array(await request.arrayBuffer())] });
    return Response.json({ lane });
  };
  const router = module.namespace.createIndependentCustodyRouter(
    () => { factories.A++; return handler('A'); },
    () => { factories.B++; if (disabled) throw new Error('Disabled fixture'); return handler('B'); },
  );
  return { router, calls, factories };
}

test('disabled B owns config under both gateway and function mounts', async () => {
  for (const mount of [canonical, mounted]) {
    const f = await fixture(true);
    const response = await f.router(new Request('https://edge.test' + mount + '/video-auto/config'));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'custody_unavailable' });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.factories, { A: 1, B: 1 });
  }
});

for (const mount of [canonical, mounted]) {
  test(`B forwards every allowlisted route canonically from ${mount}`, async () => {
    const f = await fixture();
    const body = Uint8Array.from([0, 255, 32, 123, 34, 195, 177, 34, 125, 10]);
    for (const route of routes) {
      for (const query of ['?opaque=%2f+%20&opaque=2', '?']) {
        const response = await f.router(new Request('https://edge.test' + mount + '/video-auto/' + route + query,
          { method: 'POST', headers: { 'x-probe': 'unchanged' }, body }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { lane: 'B' });
        assert.deepEqual(f.calls.at(-1), { lane: 'B', url: 'https://edge.test' + canonical + '/' + route + query,
          method: 'POST', header: 'unchanged', body: [...body] });
      }
    }
    assert.equal(f.calls.length, routes.length * 2);
    assert.ok(f.calls.every(call => call.lane === 'B'));
    assert.deepEqual(f.factories, { A: 1, B: 1 });
  });
}

test('A requests and unsupported bare video paths keep their original dispatch', async () => {
  const f = await fixture();
  for (const path of [canonical + '/config', mounted + '/config', '/video-auto/config']) {
    const request = new Request('https://edge.test' + path + '?opaque=%2f');
    const response = await f.router(request);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { lane: 'A' });
    assert.deepEqual(f.calls.at(-1), { lane: 'A', url: request.url, method: 'GET', header: null, body: [] });
  }
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.factories, { A: 1, B: 1 });
});

test('reserved invalid B paths never enter either host under either mount', async () => {
  for (const mount of [canonical, mounted]) {
    const prefix = mount + '/video-auto';
    const paths = [prefix, prefix + '/', prefix + '/unknown', prefix + '/config/extra',
      prefix + '-other/config', mount + '/%76ideo-auto/config', prefix + '/%63onfig',
      prefix + '/config%2Fextra', prefix + '/%invalid'];
    const f = await fixture();
    for (const path of paths) {
      const response = await f.router(new Request('https://edge.test' + path));
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('cache-control'), 'no-store', path);
      assert.deepEqual(await response.json(), { error: 'not_found' }, path);
      assert.deepEqual(f.calls, [], path);
    }
    assert.deepEqual(f.factories, { A: 1, B: 1 });
  }
});
