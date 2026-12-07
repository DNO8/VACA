const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { isAbsolute, join } = require('node:path');
const test = require('node:test');

const modulePath = process.env.MINIFLARE_MODULE_PATH;
const target = 'https://tgqxxnldwiqisopiclmk.supabase.co/functions/v1/d1-custody/internal-issuance-tick';
const foreign = 'https://must-not-follow.invalid/final';
const jwt = 'synthetic.only.jwt';
const token = Buffer.alloc(32, 7).toString('base64url');
const ack = '{"ok":true}';
const mediaType = 'application/json';

function runIsolated() {
  assert.ok(modulePath && isAbsolute(modulePath),
    'Set MINIFLARE_MODULE_PATH to the absolute path of a preprovisioned Miniflare package');
  const sandbox = mkdtempSync(join(tmpdir(), 'issuance-native-'));
  try {
    const home = join(sandbox, 'home'), temp = join(sandbox, 'tmp');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(temp, { mode: 0o700 });
    const child = spawnSync(process.execPath, [__filename, '--native-child'], {
      cwd: sandbox,
      env: { HOME: home, TMPDIR: temp, MINIFLARE_MODULE_PATH: modulePath },
      stdio: 'inherit',
    });
    if (child.error) throw child.error;
    assert.equal(child.signal, null, 'Native test process was interrupted');
    process.exitCode = child.status;
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function nativeTests() {
  const { Miniflare, convertV4MiniflareOptions, Response } = require(modulePath);
  const miniflareVersion = JSON.parse(readFileSync(join(modulePath, 'package.json'), 'utf8')).version;
  const { version: workerdVersion } = createRequire(require.resolve(modulePath))('workerd');
  const { compatibility_date: compatibilityDate } =
    JSON.parse(readFileSync(join(__dirname, '../wrangler.jsonc'), 'utf8'));
  const script = readFileSync(join(__dirname, '../src/worker.mjs'), 'utf8');

  async function exercise(t, status, expectedPhase) {
    const requests = [], phases = [];
    let capturePhase, phaseTimer;
    const phaseCaptured = new Promise(resolve => { capturePhase = resolve; });
    // This service receives every Worker fetch, including any attempted redirect.
    // Never delegate to network fetch, even for unexpected URLs.
    const outboundService = async request => {
      const hit = {
        url: request.url, method: request.method,
        authorization: request.headers.get('authorization'),
        issuanceToken: request.headers.get('x-d1-issuance-token'),
        contentType: request.headers.get('content-type'),
      };
      requests.push(hit);
      hit.body = await request.text();
      if (hit.url !== target) return new Response(null, { status: 403 });
      return new Response(ack, { status, headers: {
        'content-type': mediaType, ...(status === 302 ? { location: foreign } : {}),
      } });
    };
    const options = convertV4MiniflareOptions({
      host: '127.0.0.1', port: 0, cf: false, unsafeLocalExplorer: false,
      telemetry: { enabled: false },
      handleStructuredLogs({ message }) {
        if (message.startsWith('issuance_tick ')) {
          phases.push(message);
          capturePhase();
        }
      },
      workers: [{ name: 'issuance-test', modules: true, script, compatibilityDate,
        outboundService, bindings: {
          ENABLED: 'true', ISSUANCE_TARGET_URL: target,
          ISSUANCE_GATEWAY_JWT: jwt, ISSUANCE_TOKEN: token,
        } }],
    });
    assert.equal(options.workers[0].dev.outboundService.handler, outboundService,
      'Refusing to start without the synthetic outbound interceptor');
    const mf = new Miniflare(options);
    try {
      const worker = await mf.getWorker('issuance-test');
      await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(0) });
      // Workerd transports the phase on a separate stream from the scheduled RPC.
      await Promise.race([phaseCaptured, new Promise(resolve => { phaseTimer = setTimeout(resolve, 1000); })]);
    } finally {
      clearTimeout(phaseTimer);
      await mf.dispose();
    }

    const foreignHits = requests.filter(hit => hit.url !== target);
    const foreignCredentialHits = foreignHits.filter(hit => hit.authorization || hit.issuanceToken);
    t.diagnostic(`Miniflare ${miniflareVersion}; workerd ${workerdVersion}; compatibility ${compatibilityDate}`);
    t.diagnostic(`fixture status=${status}; phases=${JSON.stringify(phases)}; outbound=${requests.length}; ` +
      `foreign=${foreignHits.length}; foreignWithCredentials=${foreignCredentialHits.length}`);
    assert.equal(foreignHits.length, 0, 'no request may follow Location');
    assert.deepEqual(phases, [`issuance_tick ${expectedPhase}`]);
    assert.deepEqual(requests, [{ url: target, method: 'POST', authorization: `Bearer ${jwt}`,
      issuanceToken: token, contentType: mediaType, body: '{}' }]);
  }

  test('native scheduled turn acknowledges a 200 with exact ACK bytes',
    t => exercise(t, 200, 'acknowledged'));
  test('native scheduled turn rejects 302 without following Location or forwarding credentials',
    t => exercise(t, 302, 'unacknowledged'));
}

if (process.argv[2] === '--native-child') nativeTests();
else runIsolated();
