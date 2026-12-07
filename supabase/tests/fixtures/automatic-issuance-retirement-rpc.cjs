const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const f = require('./automatic-issuance-retirement.cjs');
const migration = path.resolve(__dirname, '../../migrations/067_d1_automatic_issuance_retirement_rpc.sql');
const signature = '(text,uuid,text,uuid';
const names = f.names.map(name => name.replace(/_core$/, ''));
const signatures = [names[0] + signature + ')', names[1] + signature + ',jsonb)'];

function withDatabase(work) {
  return f.withDatabase(async db => {
    assert.equal(db.install().status, 0, 'install canonical 066 before 067');
    const source = fs.existsSync(migration) ? fs.readFileSync(migration, 'utf8') : 'begin;\ncommit;';
    const install = (injection = '') => db.command(injection ? source.replace(/^begin;$/m, () => `begin;\n${injection}`)
      .replace(/^commit;$/m, 'rollback;') : source);
    await work(db, install);
  });
}
module.exports = { ...f, withDatabase, names, signatures,
  loadRpc: (...args) => f.load(...args).replace(`${names[0]}_core(`, `${names[0]}(`),
  retireRpc: (...args) => f.retire(...args).replace(`${names[1]}_core(`, `${names[1]}(`) };
