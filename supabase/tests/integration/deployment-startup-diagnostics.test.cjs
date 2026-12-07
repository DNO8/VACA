const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const { Buffer: NodeBuffer } = require('node:buffer');
const sourceRoot = path.resolve(__dirname, '../../functions/d1-custody');
const capability = 'SYNTHETIC_CAPABILITY_DO_NOT_LOG';
const poolA = 'GBJU5J6F2L6XXPTYADYS6NIPAP6RAJBN7SAXJDAOWIFSPEWFSCASEIXN';
const poolB = 'GAYWVFBP2YPYMU245D6AOE7WWTVZOWGPVIFVGOH5EFFSSQ3VZAVR5JCW';

async function capture(root = sourceRoot, scenario = {}) {
  const effects = { env: [], sdk: 0, rpc: 0, hosts: 0, ticks: 0, configurations: 0,
    handlers: 0, network: 0, seed: 0, inspected: 0, reports: 0 };
  const logs = [];
  const privateError = new Proxy(Object.create(null), {
    get() { effects.inspected++; throw Error('SYNTHETIC_PRIVATE_ERROR'); },
    getPrototypeOf() { effects.inspected++; throw Error('SYNTHETIC_PRIVATE_ERROR'); },
    ownKeys() { effects.inspected++; throw Error('SYNTHETIC_PRIVATE_ERROR'); },
  });
  const fail = () => { throw privateError; };
  const env = {
    D1_POOL_PUBLIC_KEY: poolA, D1_NAMESPACE: '5a08ccd6-b4ba-4b31-adc9-fe3e57a6bda7',
    D1_FIRST_LEDGER: '5676563', SUPABASE_URL: 'https://tgqxxnldwiqisopiclmk.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: capability, D1_VIDEO_AUTO_ENABLED: scenario.enabledB ? 'true' : 'false',
    D1_VIDEO_AUTO_POOL_PUBLIC_KEY: poolB, D1_VIDEO_AUTO_NAMESPACE: '8126a1f4-ed8a-41ec-905b-9ad3442e5e6e',
    D1_VIDEO_AUTO_FIRST_LEDGER: '5859490', D1_VIDEO_AUTO_OPERATING_OPERATION_ID: '25174263610757121',
    D1_VIDEO_AUTO_OPERATING_FUNDER: 'GABY7MJYU3ORNMO2THEUSO3R5H2R5FUC7VT5QHTSLGP3PAT3C4QBPEE4',
  };
  let handler;
  const bridge = {
    sdk(url, key) {
      effects.sdk++;
      assert.equal(url, env.SUPABASE_URL); assert.equal(key, capability);
      if ((scenario.fault === 'sdk_client' && effects.sdk === 1) ||
          (scenario.videoSdkFailure && effects.sdk === 2)) fail();
      if (scenario.fault === 'rpc_adapter' && effects.sdk === 1) {
        return Object.defineProperty({}, 'rpc', { get: fail });
      }
      return { rpc() { effects.rpc++; throw Error('Forbidden RPC'); } };
    },
    host(options) {
      effects.hosts++;
      if (scenario.fault === 'host_construction' && effects.hosts === 1) fail();
      return async () => {
        effects.handlers++;
        return Response.json({ network: 'TESTNET', pool_public_key: options.pool, donation_ttl_seconds: 300 },
          { headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
      };
    },
    tick() {
      effects.ticks++;
      if (scenario.fault === 'automatic_handler' && effects.ticks === 1) fail();
      return () => { throw Error('Forbidden tick request'); };
    },
    configuration() { effects.configurations++; return null; },
  };
  const context = vm.createContext({ bridge, Request, Response, URL,
    console: { error(...args) {
      effects.reports++;
      if (scenario.loggerFails) fail();
      assert.equal(args.length, 1); assert.equal(typeof args[0], 'string'); logs.push(args[0]);
    } },
    fetch() { effects.network++; throw Error('Forbidden network'); },
    Deno: {
      env: { get(name) {
        effects.env.push(name);
        if (name.includes('SECRET_SEED')) { effects.seed++; throw Error('Forbidden seed read'); }
        if (scenario.fault === 'public_configuration' && name === 'D1_POOL_PUBLIC_KEY') fail();
        if (scenario.fault === 'service_configuration' && name === 'SUPABASE_SERVICE_ROLE_KEY') return undefined;
        return env[name];
      } },
      serve(value) { assert.equal(handler, undefined); handler = value; },
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  const stubs = {
    '@supabase/supabase-js': 'export const createClient = (...args) => bridge.sdk(...args);',
    './deployment-host.ts': 'export const createCustodyDeploymentHost = options => bridge.host(options);',
    './discovery-source.ts': 'export class HorizonDiscoverySource {}',
    './refund-automatic-configuration.ts': 'export const readRefundAutomaticConfiguration = () => bridge.configuration();',
    './automatic-issuance-configuration.ts': 'export const readAutomaticIssuanceConfiguration = () => null;',
    './refund-automatic-page.ts': 'export function createRefundAutomaticPage() { throw Error("Forbidden page"); }',
    './refund-automatic-http.ts': 'export const createRefundAutomaticHttp = () => bridge.tick();',
  };
  const real = new Set(['deployment-index.ts', 'deployment-global-compat.ts', 'deployment-runtime.ts',
    'deployment-routing.ts', 'deployment-rpc-client.ts', 'deployment-startup-diagnostics.ts']);
  const modules = new Map();
  function load(specifier) {
    if (modules.has(specifier)) return modules.get(specifier);
    if (specifier === 'node:buffer') {
      const module = new vm.SyntheticModule(['Buffer'], function () {
        this.setExport('Buffer', NodeBuffer);
      }, { context });
      modules.set(specifier, module); return module;
    }
    const name = specifier.replace(/^\.\//, '');
    let source = stubs[specifier];
    if (source === undefined) {
      assert(real.has(name), `Forbidden dependency: ${specifier}`);
      source = stripTypeScriptTypes(fs.readFileSync(path.join(root, name), 'utf8'));
    }
    const module = new vm.SourceTextModule(source, { context, identifier: specifier });
    modules.set(specifier, module); return module;
  }
  const entry = load('./deployment-index.ts');
  await entry.link(load); await entry.evaluate({ timeout: 1000 });
  assert.equal(typeof handler, 'function');
  const replies = [];
  for (const suffix of ['/config', '/video-auto/config', '/config', '/video-auto/config']) {
    const reply = await handler(new Request('https://isolated.invalid/functions/v1/d1-custody' + suffix));
    replies.push({ status: reply.status, headers: Object.fromEntries(reply.headers), body: await reply.text() });
  }
  return { logs, effects, replies };
}

const unavailable = { status: 503, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  body: '{"error":"custody_unavailable"}' };
function safe(result) {
  for (const effect of ['rpc', 'network', 'seed', 'inspected']) assert.equal(result.effects[effect], 0, effect);
  assert.equal(JSON.stringify(result.logs).includes(capability), false);
  assert.equal(JSON.stringify(result.logs).includes('SYNTHETIC_PRIVATE_ERROR'), false);
  assert.deepEqual(result.replies[2], result.replies[0]);
  assert.deepEqual(result.replies[3], result.replies[1]);
}
if (require.main === module) {
  for (const stage of ['public_configuration', 'service_configuration', 'sdk_client', 'rpc_adapter',
    'host_construction', 'automatic_handler']) {
    test(`manual ${stage} failure emits one fixed diagnostic, unchanged 503 and no private reads`, async () => {
      const result = await capture(sourceRoot, { fault: stage });
      const category = stage.endsWith('configuration') ? 'configuration' : 'construction';
      assert.deepEqual(result.logs, [`d1_manual_startup_failure stage=${stage} category=${category}`]);
      assert.equal(result.effects.reports, 1); safe(result);
      assert.deepEqual(result.replies[0], unavailable); assert.deepEqual(result.replies[1], unavailable);
      assert.equal(result.effects.handlers, 0);
      const expected = {
        public_configuration: [2, 0, 0, 0], service_configuration: [6, 0, 0, 0],
        sdk_client: [6, 1, 0, 0], rpc_adapter: [6, 1, 0, 0],
        host_construction: [6, 1, 1, 0], automatic_handler: [6, 1, 1, 1],
      }[stage];
      assert.deepEqual([result.effects.env.length, result.effects.sdk, result.effects.hosts, result.effects.ticks], expected);
      assert.equal(result.effects.configurations, 0);
    });
  }
  test('successful A and enabled or disabled synthetic B retain responses without diagnostics', async () => {
    for (const enabledB of [false, true]) {
      const result = await capture(sourceRoot, { enabledB }); safe(result);
      assert.deepEqual(result.logs, []); assert.equal(result.effects.reports, 0);
      for (const [i, pool] of [[0, poolA], ...(enabledB ? [[1, poolB]] : [])]) {
        assert.deepEqual(result.replies[i], { status: 200,
          headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store', 'content-type': 'application/json' },
          body: JSON.stringify({ network: 'TESTNET', pool_public_key: pool, donation_ttl_seconds: 300 }) });
      }
      if (!enabledB) assert.deepEqual(result.replies[1], unavailable);
      assert.equal(result.effects.sdk, enabledB ? 2 : 1);
      assert.equal(result.effects.hosts, enabledB ? 2 : 1);
      assert.equal(result.effects.handlers, enabledB ? 4 : 2);
    }
  });
  test('synthetic B construction failure stays unlogged and cannot disable A', async () => {
    const result = await capture(sourceRoot, { enabledB: true, videoSdkFailure: true }); safe(result);
    assert.equal(result.replies[0].status, 200); assert.deepEqual(result.replies[1], unavailable);
    assert.deepEqual(result.logs, []); assert.equal(result.effects.reports, 0);
    assert.equal(result.effects.sdk, 2); assert.equal(result.effects.hosts, 1);
  });
  test('a throwing diagnostic sink cannot disable B or retry manual construction', async () => {
    const result = await capture(sourceRoot, { fault: 'sdk_client', enabledB: true, loggerFails: true }); safe(result);
    assert.deepEqual(result.replies[0], unavailable); assert.equal(result.replies[1].status, 200);
    assert.equal(result.effects.reports, 1); assert.deepEqual(result.logs, []);
    assert.equal(result.effects.sdk, 2); assert.equal(result.effects.hosts, 1);
  });
}
module.exports = { capture };
