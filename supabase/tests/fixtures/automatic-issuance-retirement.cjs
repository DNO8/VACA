// Opaque SQL evidence only. No SDK, keys or signatures.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const f = require('./automatic-issuance-dispatch.cjs');
const { canonical: c, jsonb, role, scope, rpc } = f;
const migration = path.resolve(__dirname, '../../migrations/066_d1_private_issuance_retirement.sql');
const select = call => `select ${call};`;
const privateCall = (name, request, s, tail = '') => `public.d1_${name}_core(${[s.actor, s.namespace, s.pool, request].map(c.text)}${tail})`;
const load = (request, s = scope) => privateCall('load_automatic_issuance_retirement', request, s);
const retire = (request, proof, s = scope) => privateCall('retire_automatic_issuance_sequence', request, s, `,${jsonb(proof)}`);
const reserve = (request, sequence, s = scope, automatic = false) => automatic
  ? rpc(request, 'd1_reserve_issuance_sequence', { p_observed_account_sequence: sequence }, s)
  : `public.d1_reserve_issuance_sequence(${c.text(request)},${c.text(c.admin)},${c.text(sequence)})`;
const active = s => `public.d1_load_active_issuance_sequence('${s.namespace}','${c.admin}')`;
const names = [load('', scope).split('(')[0], retire('', {}, scope).split('(')[0]];

async function withDatabase(work) {
  return f.withDatabase(async db => {
    const d = db.scenario();
    const source = fs.existsSync(migration) ? fs.readFileSync(migration, 'utf8') : 'begin;\ncommit;';
    const install = (injection = '') => db.command(injection ? source.replace(/^begin;$/m, () => `begin;\n${injection}`)
      .replace(/^commit;$/m, 'rollback;') : source);
    const state = () => {
      const tables = db.sql("select to_regclass('public.d1_issuance_retirements') is not null;") === 't';
      return db.snapshot() + (tables ? db.sql(`select jsonb_build_array(
        (select jsonb_agg(to_jsonb(r) order by r.request_id) from public.d1_issuance_retirements r),
        (select jsonb_agg(to_jsonb(r) order by r.namespace) from public.d1_issuance_retirement_floors r));`) : '');
    };
    const reject = (call, message, code, by) => {
      const before = state();
      assert.deepEqual(db.command(f.expectState(call, code), by), { ...f.denied(message), stdout: by ? 'SET\n' : '' });
      assert.equal(state(), before);
    };
    const make = (n, mode = 'success', age = 1) => {
      const s = { ...scope, namespace: f.id(100 + n), pool: c.key(n) };
      if (n !== 41) db.sql(`${f.activate(s.pool, s.namespace)} ${f.changeScope('enroll', s)}`);
      const request = db.admit(n, s, age), by = (op, args) => db.json(select(rpc(request, `d1_${op}`, args, s)), role);
      const when = by('register_issuance_intent').preparation_input.confirmed_at;
      const reservation = by('reserve_issuance_sequence', { p_observed_account_sequence: '10' });
      const at = db.confirm(0), passphrase = 'Test SDF Network ; September 2015';
      const advance = (ledger, at = db.confirm(0), records = [], cursor = '0', incomeOnly = false) => {
        const page = d.page(at, ledger, cursor, records);
        d.discovery(n, at, ledger, []);
        if (!incomeOnly) {
          by('record_transaction_page', { p_page: page });
          if (records.length) by('record_transaction_page', { p_page: d.page(at, ledger, page.to_cursor) });
        }
        return { namespace: s.namespace, pool: s.pool, networkPassphrase: passphrase,
          anchor: { sequence: ledger, hash: page.ledger_hash, closedAt: at }, sequence: '12', lastModifiedLedger: 901 };
      };
      const hash = c.hash(1000 + n), initial = advance(900, at);
      let record, proof, outcome;
      if (mode !== 'no-attempt') {
        by('save_unsigned_transaction', { p_unsigned_xdr: 'AAAA', p_transaction_hash: hash });
        const commitment = by('record_issuance_fee_commitment', { p_issuance_fee_stroops: '100', p_future_refund_fee_stroops: '300' });
        const donation = { donor: f.donor, asset: { type: 'native' }, amountStroops: '20000000', operationId: String(n), transactionHash: f.payment(n).transaction_hash, confirmedAt: when };
        const snapshot = { kind: 'd1_initial_financial_snapshot', revision: 1, namespace: s.namespace, network: 'TESTNET', pool: s.pool, requestId: request,
          anchor: initial.anchor, observedAt: at, expiresAt: Math.min(at + 30, when + 300), commitment,
          historyState: by('load_transaction_history_state'), creditState: by('load_operating_credit_state'), creation: {}, originalDonation: donation,
          account: { pool: s.pool, networkPassphrase: passphrase, anchor: initial.anchor, sequence: '10', baseFee: '100' },
          obligations: { donations: [donation] }, unissuedRefundOperationIds: [], unissuedRefundFeeStroops: '0',
          budget: { otherFutureFees: '0', transactionFee: '100', newFutureRefundFee: '300' } };
        const { snapshot_hash } = by('record_initial_financial_observation', { p_snapshot: snapshot });
        by('record_signed_transaction', { p_snapshot_hash: snapshot_hash, p_signed_xdr: 'AQID' });
        by('claim_submission_attempt', { p_snapshot_hash: snapshot_hash, p_attempt_id: f.id(n) });
        if (mode !== 'unknown') {
          record = d.observation(n, at, 901, hash, s.pool, '11', 14);
          if (mode === 'failed') { record.outcome = 'failed'; record.raw.transaction.successful = false; }
          // Deliberately put inclusion at 901 under a later observation context.
          record.context.anchor = { sequence: 902, hash: c.hash(902), closedAt: at };
          proof = advance(902, at, [record]);
          const evidence = { kind: 'd1_initial_issuance_outcome', revision: 1, observation: record,
            outcome: record.outcome, claimableBalanceId: mode === 'failed' ? null : '00000000' + c.hash(n) };
          outcome = db.json(`select public.d1_record_issuance_outcome('${request}','${c.admin}',${jsonb(evidence)});`, role);
        }
      }
      return { s, request, reservation, record, outcome, proof: proof || advance(902, at), advance, by };
    };
    await work({ ...db, install, reject, state, make });
  });
}
module.exports = { ...f, withDatabase, select, load, retire, reserve, active, names };
