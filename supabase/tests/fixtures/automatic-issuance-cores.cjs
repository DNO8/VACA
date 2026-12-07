// Owned, isolated PostgreSQL lifecycle comes from the 061 fixture. Reuse the
// canonical synthetic 019/024/028 artifact builders, never a signing SDK.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const base = require('./automatic-preparation-cores.cjs');
const canonical = require('./automatic-refund-admission.cjs');
const directory = path.join(__dirname, '../../migrations');
const target = path.join(directory, '064_d1_automatic_issuance_cores.sql');
const core = name => `${name}_automatic_core`;

async function withDatabase(signatures, work) {
  const names = new Set(signatures.map(s => s.split('(')[0]));
  return base.withDatabase(async db => {
    for (const file of fs.readdirSync(directory).sort()) {
      const number = Number(file.slice(0, 3));
      if (number >= 16 && number <= 63 && number !== 23) db.sql(fs.readFileSync(path.join(directory, file), 'utf8'));
    }
    db.sql(`insert into public.incidents values ('membership','vaquita','${base.beneficiary}');`);
    const source = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : 'begin;\nset local search_path = \'\';\ncommit;';
    const attempt = (injection = '') => db.command(injection ? source
      .replace(/^begin;$/m, () => `begin;\n${injection}`).replace(/^commit;$/m, 'rollback;') : source);
    const relations = db.json(`select jsonb_agg(quote_ident(tablename) order by tablename)
      from pg_catalog.pg_tables where schemaname = 'public';`);
    const snapshot = () => db.sql(`select jsonb_build_array(${relations.map(table =>
      `(select coalesce(jsonb_agg(to_jsonb(r) order by to_jsonb(r)), '[]') from public.${table} r)`).join(',')});`);
    const rejected = (query, message, role) => {
      const before = snapshot();
      assert.deepEqual(db.command(query, role), { status: 1, stdout: role ? 'SET\n' : '', stderr: `ERROR:  ${message}\n` });
      assert.equal(snapshot(), before, message);
    };
    // Adapt only fixture call targets/actors. Donor, fee amounts, transaction
    // shapes and all canonical validations remain unchanged. No journal inserts.
    const scenario = (privateCalls = false) => {
      const adapt = source => {
        let query = source.replaceAll(canonical.beneficiary, base.beneficiary);
        if (!privateCalls) return query;
        query = query.replaceAll(`"authorized_by":"${canonical.admin}"`, `"authorized_by":"${base.actor}"`)
          .replace('public.d1_prepare(', 'public.d1_prepare_automatic_core(');
        return query.replace(/public\.(d1_\w+)\(('[-\w]+',\s*)'[-\w]+'/g, (call, name, id) =>
          names.has(name) ? `public.${core(name)}(${id}'${base.actor}'` : call);
      };
      const role = privateCalls ? undefined : 'service_role';
      return canonical.domain({ sql: q => db.sql(adapt(q), role), json: q => db.json(adapt(q), role) });
    };
    await work({ ...db, attempt, snapshot, rejected, scenario });
  });
}
module.exports = { ...base, core, withDatabase, canonical };
