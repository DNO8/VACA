const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { resolve } = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const test = require('node:test');

const source = fs.readFileSync(
  resolve(__dirname, '../../functions/d1-custody/deployment-routing.ts'),
  'utf8',
);
const mounts = ['/functions/v1/d1-custody', '/d1-custody'];

async function fixture(aFail = false, bFail = false, requestFail = false) {
  const m = new vm.SourceTextModule(stripTypeScriptTypes(source), {
    context: vm.createContext({ Request, Response, URL }),
  });
  await m.link(() => { throw Error('Unexpected dependency'); });
  await m.evaluate();
  const calls = [], counts = [0, 0], failure = Error('inert failure');
  const router = m.namespace.createIndependentCustodyRouter(
    ...[aFail, bFail].map((fail, i) => () => {
      counts[i]++;
      if (fail) throw failure;
      return async req => {
        calls.push([i, req]);
        if (i === 1 && requestFail) throw failure;
        return new Response(String(i));
      };
    }),
  );
  return { router, calls, counts, failure };
}

test('whole-mount and route encodings remain reserved', async () => {
  const f = await fixture();
  for (const mount of mounts) {
    const prefix = mount + '/video-auto';
    const encoded = '/' + [...prefix.slice(1)]
      .map(c => '%' + c.charCodeAt(0).toString(16)).join('');
    const paths = [
      encoded + '/config',
      prefix.replace('/d1-custody', '/%641-custody') + '/config',
      prefix.replace('/video-auto', '%2Fvideo-auto') + '/config',
      prefix + '/%63onfig',
      prefix + '/config/',
      prefix + '/config/extra',
      prefix + 'collision/config',
      prefix + '/%invalid',
    ];
    for (const path of paths) {
      const r = await f.router(new Request('https://edge.test' + path));
      assert.equal(r.status, 404, path);
      assert.equal(r.headers.get('cache-control'), 'no-store', path);
      assert.equal(await r.text(), '{"error":"not_found"}', path);
      assert.equal(f.calls.length, 0, path);
    }
  }
  assert.deepEqual(f.counts, [1, 1]);
});

test('A retains Request identity, including unsupported bare B alias', async () => {
  const f = await fixture();
  for (const path of [
    '/d1-custody/config',
    '/functions/v1/d1-custody/refund',
    '/video-auto/config',
    '/%64ifferent/config',
  ]) {
    const req = new Request('https://edge.test' + path + '?', {
      method: 'PATCH',
      headers: { 'x-inert': 'same' },
      body: Uint8Array.from([0, 255, 10]),
    });
    assert.equal(await (await f.router(req)).text(), '0');
    assert.equal(f.calls.at(-1)[1], req);
    assert.deepEqual(
      [...new Uint8Array(await req.arrayBuffer())], [0, 255, 10],
    );
  }
  assert.deepEqual(f.counts, [1, 1]);
});

test('B failures never fall back to A; A failure leaves B available', async () => {
  for (const mount of mounts) {
    const req = () =>
      new Request('https://edge.test' + mount + '/video-auto/config');

    const absent = await fixture(false, true);
    const r = await absent.router(req());
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(await r.text(), '{"error":"custody_unavailable"}');
    assert.equal(absent.calls.length, 0);
    assert.deepEqual(absent.counts, [1, 1]);

    const rejected = await fixture(false, false, true);
    await assert.rejects(
      rejected.router(req()), e => e === rejected.failure,
    );
    assert.deepEqual(rejected.calls.map(c => c[0]), [1]);
    assert.deepEqual(rejected.counts, [1, 1]);

    const onlyB = await fixture(true, false);
    assert.equal(await (await onlyB.router(req())).text(), '1');
    assert.deepEqual(onlyB.calls.map(c => c[0]), [1]);
    assert.deepEqual(onlyB.counts, [1, 1]);
  }
});
