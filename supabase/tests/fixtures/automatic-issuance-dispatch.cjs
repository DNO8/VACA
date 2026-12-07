const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const f = require('./automatic-issuance-cores.cjs');
const { id, jsonb, actor, canonical: c } = f;
const role = 'service_role', namespace = id(141), pool = c.key(41);
const scope = { actor, namespace, pool };
const scopeArgs = s => [s.actor, s.namespace, s.pool].map(c.text).join(',');
const rpc = (request, name, payload = {}, s = scope) =>
  `public.d1_automatic_issuance(${scopeArgs(s)},${c.text(request)},${c.text(name)},${jsonb(payload)})`;
const changeScope = (verb, s = scope) => `select public.d1_${verb}_issuance_service_scope(${scopeArgs(s)});`;
const denied = message => ({ status: 1, stdout: 'SET\n', stderr: `ERROR:  ${message}\n` });
const expectState = (call, code) => `do $$ begin perform ${call}; exception when others then
  if sqlstate <> '${code}' then raise exception 'expected SQLSTATE ${code}, got %: %', sqlstate, sqlerrm; end if;
  raise; end; $$;`;

async function withDatabase(work) {
  return f.withDatabase([], async db => {
    assert.equal(db.attempt().status, 0);
    const migration = path.resolve(__dirname, '../../migrations/065_d1_automatic_issuance_dispatch.sql');
    // Test-first reaches the public interface if 065 is still absent.
    if (fs.existsSync(migration)) db.sql(fs.readFileSync(migration, 'utf8'));
    db.sql(f.activate(pool, namespace));
    db.sql(changeScope('enroll'));
    const admit = (n, s = scope, age) => {
      const proof = { ...f.payment(n, { pool: s.pool }), confirmed_at: db.confirm(age),
        ledger: f.activationLedger, memo_hash: f.memo };
      return db.json(`select public.d1_prepare_automatic(${scopeArgs(s)},
        '${f.request(1).incident_id}',${jsonb(proof)});`, role).request_id;
    };
    const digest = () => createHash('sha256').update(db.snapshot()).digest('hex');
    const reject = (call, message, code, by = role) => {
      const before = digest();
      const result = db.command(expectState(call, code), by);
      assert.equal(digest(), before, 'rejection changed journal rows or counters');
      assert.deepEqual(result, denied(message));
    };
    // Check a real blocked backend, not just overlapping JavaScript promises.
    async function race(firstSql, secondSql, firstRole, secondRole) {
      const first = db.concurrent(`set application_name='dispatch_holder'; begin; ${firstSql}
        select pg_sleep(3); commit;`, firstRole);
      await db.waitForSleep('dispatch_holder');
      let done = false;
      const second = db.concurrent(`set application_name='dispatch_waiter'; ${secondSql}`, secondRole)
        .then(result => { done = true; return result; });
      let waited = false;
      while (!done && !waited) {
        waited = db.sql(`select exists(select 1 from pg_stat_activity
          where application_name='dispatch_waiter' and cardinality(pg_blocking_pids(pid)) > 0);`) === 't';
        if (!waited) await new Promise(resolve => setTimeout(resolve, 25));
      }
      return { waited, first: await first, second: await second };
    }
    await work({ ...db, admit, digest, reject, race });
  });
}
module.exports = { ...f, withDatabase, role, namespace, pool, scope, rpc, denied, expectState, changeScope };
