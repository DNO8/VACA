'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('../fixtures/automatic-successor-evidence.cjs');
const name = 'd1_assert_automatic_financial_arithmetic';
const migration = path.resolve(__dirname, '../../migrations/071_d1_automatic_financial_validation.sql');
// Detached arithmetic, not a canonical financial snapshot or funding proof.
function example() {
  return {
    principal: [{ asset: { type: 'native' }, grossStroops: '20000000', dischargedStroops: '5000000', netStroops: '15000000' }],
    account: { pool: f.scope.pool, networkPassphrase: 'Test SDF Network ; September 2015',
      anchor: { sequence: 900, hash: 'a'.repeat(64), closedAt: 1000 }, baseFee: '100', baseReserve: '5000000',
      sequence: '10', lastModifiedLedger: 899, native: { balance: '100000000', sellingLiabilities: '0' },
      issuedBalances: [], account: { subentry_count: 0, num_sponsoring: 0, num_sponsored: 0 } },
    fees: { approvedOperatingCreditStroops: '50000000', actualPoolFeesStroops: '100',
      unissuedRefundOperationIds: ['1'], unissuedRefundHoldStroops: '100',
      priorRefundHolds: [{ requestId: f.id(1), amountStroops: '300' }], priorRefundHoldStroops: '300',
      currentIssuanceFeeStroops: '100', currentRefundHoldStroops: '300' },
    budget: { currentMinimum: '10000000', otherFutureFees: '400', newClaimantReserve: '10000000',
      transactionFee: '100', newFutureRefundFee: '300', requiredOperating: '20000800', teamCap: '49999900',
      physicalCap: '85000000', availableOperating: '49999900', remainingOperating: '29999100' }
  };
}
function issued(x, code = 'USD') {
  x.principal.push({ asset: { type: 'issued', code, issuer: f.donor },
    grossStroops: '12000000', dischargedStroops: '2000000', netStroops: '10000000' });
  x.account.issuedBalances.push({ code, issuer: f.donor, balance: '12000000', sellingLiabilities: '1000000' });
  return x;
}
test('071 owner-private automatic financial arithmetic', async t => f.withDatabase(async db => {
  db.install();
  if (fs.existsSync(migration)) db.sql(fs.readFileSync(migration, 'utf8'));
  const expression = x => `public.${name}(${[x.principal, x.account, x.fees, x.budget].map(f.jsonb).join(',')})`;
  function check(x, accepted = true, role) {
    const before = db.state(), code = role ? '42501' : '22023';
    const sql = accepted ? `select ${expression(x)};` : `do $$ begin perform ${expression(x)};
      exception when others then if sqlstate <> '${code}' then
      raise exception 'unexpected SQLSTATE %: %', sqlstate, sqlerrm; end if; raise; end $$;`;
    let got;
    try { got = db.command(sql, role); }
    finally { assert.equal(db.state(), before, 'public financial state or owner changed'); }
    assert.deepEqual(got, { status: accepted ? 0 : 1, stdout: (role ? 'SET\n' : '') + (accepted ? '\n' : ''),
      stderr: accepted ? '' : role ? `ERROR:  permission denied for function ${name}\n`
        : 'ERROR:  automatic_financial_snapshot_unavailable\n' });
  }
  const reject = change => { const x = example(); change(x); check(x, false); };
  await t.test('native discharge, exact retained holds and sponsorship budget', () => {
    check(example());
    const x = example();
    x.account.account = { subentry_count: 1, num_sponsoring: 2, num_sponsored: 1 };
    Object.assign(x.budget, { currentMinimum: '20000000', requiredOperating: '30000800', remainingOperating: '19999100' });
    check(x);
    for (const key of Object.keys(x.budget)) reject(v => { v.budget[key] = String(BigInt(v.budget[key]) + 1n); });
  });
  await t.test('application and inherited PUBLIC roles cannot execute', () => {
    for (const role of ['anon', 'authenticated', 'service_role', 'fixture_ungranted']) check(example(), false, role);
  });
  await t.test('issued balances cover the exact ordered asset union', () => {
    check(issued(example()));
    check(issued(issued(example(), 'A'), 'A0'));
    reject(x => { issued(x); x.account.issuedBalances = []; });
    reject(x => { issued(x); x.principal.pop(); });
    reject(x => { issued(x); x.account.issuedBalances[0].balance = '10000000'; });
    reject(x => { issued(x); x.principal.push(structuredClone(x.principal[1])); });
    reject(x => { issued(x); x.account.issuedBalances.push(structuredClone(x.account.issuedBalances[0])); });
    reject(x => { issued(issued(x, 'A0'), 'A'); });
    reject(x => { issued(x); x.principal[1].asset.code = 'bad-code'; });
  });
  await t.test('principal is discharged once, never negative or silently rounded', () => {
    for (const field of ['grossStroops', 'dischargedStroops', 'netStroops']) {
      for (const value of ['01', '-1', '1.0', '9223372036854775808', 1, null]) reject(x => { x.principal[0][field] = value; });
    }
    reject(x => { x.principal[0].dischargedStroops = '20000001'; });
    reject(x => { x.principal[0].netStroops = '15000001'; });
    reject(x => { x.principal = []; });
  });
  await t.test('refund identities and exact fee sums remain conservative', () => {
    const x = example(); x.fees.unissuedRefundOperationIds = ['18446744073709551615']; check(x);
    for (const ids of [['0'], ['01'], ['2', '1'], ['1', '1'], ['18446744073709551616']]) reject(v => { v.fees.unissuedRefundOperationIds = ids; });
    reject(v => { v.fees.unissuedRefundHoldStroops = '0'; });
    reject(v => { v.fees.priorRefundHoldStroops = '0'; });
    reject(v => { v.fees.priorRefundHolds.push(structuredClone(v.fees.priorRefundHolds[0])); });
    reject(v => { v.fees.priorRefundHolds[0].requestId = 'not-a-uuid'; });
    reject(v => { v.fees.priorRefundHolds[0].amountStroops = '0'; });
    reject(v => { v.fees.currentIssuanceFeeStroops = '99'; });
    reject(v => { v.fees.currentRefundHoldStroops = '199'; });
  });
  await t.test('bounded reserve, caps and checkpoint/account integers', () => {
    reject(x => { x.account.baseReserve = '9223372036854775807'; });
    reject(x => { x.account.native.sellingLiabilities = '9223372036854775807'; });
    reject(x => { x.fees.actualPoolFeesStroops = '50000001'; });
    reject(x => { x.account.account.num_sponsored = 3; });
    reject(x => { x.account.account.num_sponsoring = 4294967296; });
    reject(x => { x.account.account.subentry_count = '0'; });
    reject(x => { x.account.anchor.closedAt = 9007199254740992; });
    reject(x => { x.account.lastModifiedLedger = 901; });
    reject(x => { x.account.networkPassphrase = 'PUBLIC'; });
  });
  await t.test('exact nested key sets and bounded collections', () => {
    for (const field of ['account', 'fees', 'budget']) reject(x => { x[field].extra = true; });
    reject(x => { x.principal[0].asset.extra = true; });
    reject(x => { x.account.native.extra = true; });
    reject(x => { x.fees = null; });
    reject(x => { x.fees.unissuedRefundOperationIds = Array.from({ length: 1001 }, (_, i) => String(i + 1)); });
  });
}));
