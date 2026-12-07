// Opaque SQL fixtures, not Horizon, signature or CB evidence.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const f = require('./automatic-issuance-retirement.cjs');
const { canonical: c, scope, jsonb, select, role } = f;
const dir = path.join(__dirname, '../../migrations');
const load = (s = scope) => `public.d1_load_issuance_observer(${[s.actor, s.namespace, s.pool].map(c.text)})`;
const commit = (v, p, s = scope) => load(s).replace('load_issuance_observer', 'commit_issuance_observer_page').slice(0, -1) + `,${v},${jsonb(p)})`;
const memo = id => createHash('sha256').update(`vaca.d1.donation.v1\n${id}`).digest('hex');
const record = (ledger, tx, time, patch = {}) => {
  const id = String((BigInt(ledger) << 32n) + BigInt(tx) * 4096n + 1n);
  return { type: 'incoming_payment', paging_token: id, operation_id: id, ledger,
    transaction_hash: c.hash(tx), confirmed_at: time, memo_hash: memo('membership'), ...patch };
};
const page = (ledger, at, from = '0', records = []) => ({ revision: 1, from_cursor: from,
  to_cursor: records.at(-1)?.paging_token ?? from, through_ledger: ledger, ledger_hash: c.hash(ledger),
  closed_at: at, complete: records.length === 0, records });
const tables = ['d1_issuance_observer_state', 'd1_issuance_observer_events'];
async function withDatabase(work) {
  await f.withDatabase(async db => {
    const base = db.install();
    assert.equal(base.status, 0, base.stderr); assert.equal(base.stderr, '');
    const file = path.join(dir, '068_d1_issuance_observer_admission.sql');
    const present = fs.existsSync(file);
    const source = present ? fs.readFileSync(file, 'utf8') : 'begin;\ncommit;';
    const install = (injection = '') => db.command(injection ? source.replace(/^begin;$/m, `begin;\n${injection}`).replace(/^commit;$/m, 'rollback;') : source);
    const events = () => db.json(`select coalesce(jsonb_agg(to_jsonb(e) order by operation_id),'[]') from public.${tables[1]} e;`);
    async function reject(call, msg, code, by = role) {
      const before = tables.map(t => db.sql(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)),'[]') from public.${t} t;`));
      const financial = db.state();
      assert.deepEqual(db.command(f.expectState(call, code), by), { ...f.denied(msg), stdout: by ? 'SET\n' : '' });
      assert.equal(db.state(), financial);
      assert.deepEqual(tables.map(t => db.sql(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)),'[]') from public.${t} t;`)), before);
    }
    await work({ ...db, present, install, events, reject, read: call => db.json(select(call), role) });
  });
}
module.exports = { ...f, withDatabase, load, commit, record, page, memo, tables };
