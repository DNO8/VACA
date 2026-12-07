'use strict';
// Local PostgreSQL only. The launcher pins loopback and discards inherited configuration.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { resolveFixtureRuntime } = require('../integration/fixture-runtime.cjs');
const repo = path.resolve(__dirname, '../../..');
const migrations = path.join(repo, 'supabase/migrations');
const migration = '062_d1_issuance_service_scope.sql';
const quote = x => x == null ? 'null' : `'${x.replaceAll("'", "''")}'`;

async function isolated(t) {
  const { launcher, env, connectionArgs } = resolveFixtureRuntime();
  assert.equal(process.platform, 'linux');
  assert.deepEqual(env, {});
  assert.deepEqual(connectionArgs, []);
  assert.ok(fs.realpathSync(launcher).startsWith('/tmp/'));
  const socket = net.createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const fixture = fs.mkdtempSync('/tmp/vaca-d1-issuance-scope-'), data = path.join(fixture, 'data');
  const pidFile = path.join(data, 'postmaster.pid'), pending = new Set();
  const args = ['-p', String(port), '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-At'];
  const options = { env, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024 };
  const run = argv => {
    const { error, status, stdout, stderr } = spawnSync(process.execPath, [launcher, ...argv], options);
    assert.ifError(error);
    return { status, stdout, stderr };
  };
  const success = result => {
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.equal(result.stderr, '');
    return result.stdout;
  };
  const psql = verbosity => ['psql', ...args, '--set', `VERBOSITY=${verbosity}`];
  const raw = (query, verbosity = 'terse') => run([...psql(verbosity), '-c', query]);
  const sql = query => success(raw(query));
  const apply = (name, body) => {
    const file = path.join(fixture, name);
    fs.writeFileSync(file, body);
    success(run([...psql('terse'), '-q', '-f', file]));
  };
  const applyScope = () => {
    const file = path.join(migrations, migration);
    // The behavior cases, not a missing source file, are the RED on the base.
    if (fs.existsSync(file)) apply(migration, fs.readFileSync(file, 'utf8'));
  };
  const session = (name, query) => {
    const child = spawn(process.execPath, [launcher, ...psql('terse'), '-c',
      `set application_name=${quote(name)}; ${query}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
    pending.add(done);
    done.then(() => pending.delete(done), () => pending.delete(done));
    return done;
  };
  const observe = async (query, description) => {
    const deadline = Date.now() + 4000;
    do {
      if (sql(query) === 't\n') return;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail(`PostgreSQL did not observe ${description}`);
  };
  const sleeping = name => observe(`select exists(select 1 from pg_stat_activity where
    application_name=${quote(name)} and wait_event='PgSleep');`, `${name} holding its transaction`);
  const blocked = (waiter, ...holders) => observe(`select exists(select 1 from pg_stat_activity w
    join pg_stat_activity h on h.pid=any(pg_blocking_pids(w.pid))
    where w.application_name=${quote(waiter)} and h.application_name in (${holders.map(quote).join(',')})
  );`, `${waiter} blocked by ${holders.join(' or ')}`);
  const hold = name => `select fixture.hold(${quote(name)});`;
  const release = name => assert.equal(sql(`insert into fixture.released values (${quote(name)});`), 'INSERT 0 1\n');
  let pid, cleanup;
  const close = () => cleanup ??= (async () => {
    if (fs.existsSync(pidFile)) {
      pid ||= Number(fs.readFileSync(pidFile, 'utf8').split('\n')[0]);
      success(run(['pg_ctl', '-D', data, '-m', 'immediate', '-w', '-t', '5', 'stop']));
    }
    await Promise.allSettled(pending);
    assert.equal(fs.existsSync(pidFile), false);
    if (pid) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    fs.rmSync(fixture, { recursive: true });
    assert.equal(fs.existsSync(fixture), false);
    console.log(`OWNED_PG_STOPPED_PID_${pid}_GONE_FIXTURE_REMOVED ${fixture}`);
  })();
  const terminate = () => close().then(() => process.exit(143), error => { console.error(error); process.exit(1); });
  process.once('SIGTERM', terminate);
  t.after(async () => { try { await close(); } finally { process.removeListener('SIGTERM', terminate); } });
  success(run(['initdb', '-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C']));
  success(run(['pg_ctl', '-D', data, '-l', path.join(fixture, 'postgres.log'), '-o',
    `-p ${port} -c statement_timeout=12000`, '-w', '-t', '5', 'start']));
  pid = Number(fs.readFileSync(pidFile, 'utf8').split('\n')[0]);
  apply('fixture.sql', `create role anon; create role authenticated; create role service_role bypassrls;
    create role outsider;
    create table public.admin_wallets(public_key text primary key);
    create table public.incidents(incident_id text primary key, donation_status text, stellar_pubkey text);
    create schema fixture;
    create table fixture.released(name text primary key);
    create function fixture.hold(p_name text) returns void language plpgsql as $$
    begin
      while not exists (select 1 from fixture.released where name = p_name) loop
        perform pg_sleep(0.03);
      end loop;
    end $$;`);
  require('./retained-schema-loader.cjs').applyRetainedSchema(apply);
  // Include the existing manual/refund chain, including 047a and 060; never load 061.
  for (const name of fs.readdirSync(migrations).filter(name => /^0(?:1[5-9]|[2-5][0-9]|60)a?_.*\.sql$/.test(name)).sort()) {
    apply(name, fs.readFileSync(path.join(migrations, name), 'utf8'));
  }
  const definitions = () => JSON.parse(sql(`select jsonb_object_agg(p.oid::regprocedure::text,
    jsonb_build_array(pg_get_functiondef(p.oid), p.proacl))
    from pg_proc p join pg_namespace n on p.pronamespace=n.oid where n.nspname='public' and p.prokind='f';`));
  const tables = () => JSON.parse(sql(`select jsonb_agg(quote_ident(tablename) order by tablename)
    from pg_tables where schemaname='public';`));
  const snapshot = names => sql(`select jsonb_build_array(${names.map(name =>
    `(select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]') from public.${name} t)`).join(',')});`);
  return { raw, sql, session, sleeping, blocked, hold, release, applyScope, definitions, tables, snapshot };
}

module.exports = { isolated, quote };
