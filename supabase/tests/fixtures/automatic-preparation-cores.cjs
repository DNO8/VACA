// Owned loopback PostgreSQL only. Never inherit connection settings or use real wallets.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { resolveFixtureRuntime } = require('../integration/fixture-runtime.cjs');

const repo = path.resolve(__dirname, '../../..');
const migration = name => path.join(repo, 'supabase/migrations', name);
const coreMigration = migration('061_d1_automatic_preparation_cores.sql');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jsonb = value => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;

function syntheticPublicKey(n) {
  const bytes = [48, ...Array(32).fill(n)];
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 32768) ? 4129 : 0)) & 65535;
  }
  bytes.push(crc & 255, crc >> 8);
  const bits = bytes.map(byte => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g).map(group => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(group, 2)]).join('');
}

const [admin, actor, donor, beneficiary, pool, historicalPool] = Array.from({ length: 6 }, (_, i) => syntheticPublicKey(i));
const namespace = id(900);
const incident = 'fixture-automatic-preparation';
const activationLedger = 900;
const memo = createHash('sha256').update(`vaca.d1.donation.v1\n${incident}`).digest('hex');
const deadline = confirmed => new Date((confirmed + 300) * 1000).toISOString().replace('.000Z', 'Z');
const payment = (n, patch) => ({ transaction_hash: 'a'.repeat(64), operation_id: String(n),
  donor, pool, asset: { type: 'native' }, amount: '2.0000000', ...patch });
const request = (confirmed, patch) => ({ version: 1, incident_id: incident, donor, beneficiary,
  asset: { type: 'native' }, amount: '2.0000000', deadline: deadline(confirmed), ...patch });
const input = (n, confirmed, patch) => ({ request_id: id(n), authorized_by: actor,
  payment: payment(n), request: request(confirmed), confirmed_at: confirmed, ledger: activationLedger,
  memo_hash: memo, ...patch });
const reserve = (n, by, value, name = 'd1_reserve_release_automatic_core') =>
  `select public.${name}('${id(n)}','${by}',${jsonb(value)});`;
const allocate = (n, by, value, expectedPool = value.pool, name = 'd1_allocate_donation_automatic_core') =>
  `select public.${name}('${id(n)}','${by}',${jsonb(value)},'${expectedPool}');`;
const prepare = (value, name = 'd1_prepare_automatic_core') => `select public.${name}(${jsonb(value)});`;
const activate = (value = pool, ns = namespace) =>
  `select public.d1_activate_pool('${ns}','${value}',${activationLedger});`;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function withDatabase(work) {
  assert.equal(process.platform, 'linux', 'Use the isolated Linux fixture toolchain');
  const { launcher, temp, env, connectionArgs } = resolveFixtureRuntime({
    env: { D1_TOOL_ROOT: process.env.D1_TOOL_ROOT }, tmpdir: '/tmp',
  });
  const port = await freePort();
  const fixture = fs.mkdtempSync(path.join(temp, 'vaca-d1-auto-cores-'));
  const data = path.join(fixture, 'data');
  const pidFile = path.join(data, 'postmaster.pid');
  const tmpPaths = new Set();
  const children = [];
  let pid;
  function record(stderr) {
    for (const [, dir] of stderr.matchAll(/SCRATCH=([^\r\n]+)/g)) tmpPaths.add(dir);
  }
  function run(tool, args) {
    const { error, status, stdout, stderr } = spawnSync(process.execPath, [launcher, tool, ...args], {
      env, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(error);
    record(stderr);
    return { status, stdout, stderr };
  }
  function ok(result, expected = 0) {
    assert.equal(result.status, expected, JSON.stringify(result));
    assert.equal(result.stderr, '');
    return result.stdout;
  }
  const args = [...connectionArgs, '-p', String(port), '-U', 'postgres', '-v', 'ON_ERROR_STOP=1',
    '-v', 'VERBOSITY=terse', '-At'];
  const prefix = role => role ? `set role ${role}; ` : '';
  const command = (source, role) => run('psql', [...args, '-c', prefix(role) + source]);
  const sql = (source, role) => ok(command(source, role)).replace(/^SET\n/, '').trimEnd();
  const json = (source, role) => JSON.parse(sql(source, role));
  const apply = (name, source) => {
    const file = path.join(fixture, name);
    fs.writeFileSync(file, source);
    ok(run('psql', [...args, '-q', '-f', file]));
  };
  const concurrent = (source, role) => {
    const child = spawn(process.execPath, [launcher, 'psql', ...args, '-c', prefix(role) + source], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', status => { record(stderr); resolve({ status, stdout, stderr }); });
    });
    children.push(result);
    return result;
  };
  async function waitForSleep(label) {
    const until = Date.now() + 3000;
    do {
      if (sql(`select exists(select from pg_catalog.pg_stat_activity
          where application_name = '${label}' and wait_event = 'PgSleep');`) === 't') return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < until);
    assert.fail(`fixture session ${label} did not reach its lock marker`);
  }
  let cleanupPromise;
  const cleanup = () => cleanupPromise ??= (async () => {
    if (fs.existsSync(pidFile)) ok(run('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '5', 'stop']));
    await Promise.allSettled(children);
    if (fs.existsSync(path.join(data, 'PG_VERSION'))) ok(run('pg_ctl', ['-D', data, 'status']), 3);
    assert.equal(fs.existsSync(pidFile), false);
    if (pid) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'owned postmaster PID still exists');
    for (const dir of tmpPaths) assert.equal(fs.existsSync(dir), false, `launcher scratch remains: ${dir}`);
    fs.rmSync(fixture, { recursive: true });
    assert.equal(fs.existsSync(fixture), false);
    console.log(`OWNED_PG_PID_GONE=${pid}; FIXTURE_REMOVED=${fixture}`);
  })();
  const terminate = () => { cleanup().then(() => process.exit(143), error => { console.error(error); process.exit(1); }); };
  process.once('SIGTERM', terminate);
  try {
    ok(run('initdb', ['-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C']));
    ok(run('pg_ctl', ['-D', data, '-l', path.join(fixture, 'postgres.log'), '-o',
      `-h 127.0.0.1 -p ${port} -c statement_timeout=8000`, '-w', '-t', '5', 'start']));
    pid = Number(fs.readFileSync(pidFile, 'utf8').split('\n')[0]);
    assert.ok(Number.isInteger(pid) && pid > 1);
    apply('setup.sql', `create role anon; create role authenticated; create role service_role; create role fixture_ungranted;
      -- Simulate inherited application EXECUTE defaults as well as PostgreSQL PUBLIC defaults.
      alter default privileges grant execute on functions to anon, authenticated, service_role;
      create table public.admin_wallets(public_key text primary key);
      create table public.incidents(incident_id text primary key, donation_status text, stellar_pubkey text);
      insert into public.admin_wallets values ('${admin}');
      insert into public.incidents values ('${incident}', 'vaquita','${beneficiary}'), ('fixture-unpromoted', 'draft','${beneficiary}');`);
    require('./retained-schema-loader.cjs').applyRetainedSchema(apply);
    for (const file of ['015_d1_testnet_custody.sql', '023_d1_legacy_allocation_guard.sql']) {
      apply(file, fs.readFileSync(migration(file), 'utf8'));
    }
    apply('observe.sql', `create function public.fixture_preparation_snapshot() returns jsonb language sql set search_path = '' as $$
      select jsonb_build_object(
        ${[
          ['reservations', 'release_requests', 'request_id'], ['payments', 'donation_payments', 'transaction_hash, operation_id'],
          ['allocations', 'donation_allocations', 'request_id'], ['preparations', 'd1_preparations', 'request_id'],
          ['pools', 'd1_pools', 'namespace'], ['admins', 'admin_wallets', 'public_key'],
          ['fences', 'd1_legacy_pool_fences', 'pool'],
        ].map(([key, table, order]) => `'${key}', (select coalesce(jsonb_agg(to_jsonb(t) order by ${order}), '[]'::jsonb) from public.${table} t)`).join(',\n')}
      ); $$;
      revoke all on function public.fixture_preparation_snapshot() from public, anon, authenticated, service_role;`);
    const snapshot = () => sql('select public.fixture_preparation_snapshot();');
    const observe = () => JSON.parse(snapshot());
    const confirm = (secondsAgo = 1) => Number(sql(`select floor(extract(epoch from clock_timestamp()))::bigint - ${secondsAgo};`));
    const rejected = (source, message, role) => {
      const before = snapshot();
      assert.deepEqual(command(source, role), { status: 1, stdout: role ? 'SET\n' : '', stderr: `ERROR:  ${message}\n` });
      assert.equal(snapshot(), before, `rejected statement mutated the fixture: ${message}`);
    };
    // Missing 061 lets test-first hit the SQL interface, not an ENOENT.
    const coreSql = fs.existsSync(coreMigration) ? fs.readFileSync(coreMigration, 'utf8') : '';
    const attemptMigration = (injected = '') => run('psql', [...args, '-q', '-c', injected
      ? (coreSql || 'begin;\ncommit;').replace(/^begin;$/im, `begin;\n${injected}`).replace(/^commit;$/im, 'rollback;')
      : (coreSql || 'begin;\ncommit;')]);
    await work({ sql, json, command, concurrent, waitForSleep, rejected, snapshot, observe, confirm, attemptMigration });
  } finally {
    process.removeListener('SIGTERM', terminate);
    await cleanup();
  }
}

module.exports = { withDatabase, admin, actor, donor, beneficiary, pool, historicalPool, namespace,
  activationLedger, memo, id, jsonb, deadline, payment, request, input, reserve, allocate, prepare, activate };
