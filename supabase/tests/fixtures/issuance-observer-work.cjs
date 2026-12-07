const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const f = require('./issuance-observer-admission.cjs');
const { scope, role, canonical: c, record, commit, page, select, jsonb } = f;
const args = s => [s.actor, s.namespace, s.pool].map(c.text).join(',');
const pick = (s = scope) => `public.d1_select_issuance_observer_work(${args(s)})`;
const report = (w, phase, request = null, s = scope, version = w.version) =>
  `public.d1_record_issuance_observer_progress(${args(s)},${c.text(w.operation_id)},${c.text(version)},${jsonb({ phase, request_id: request })})`;
const table = 'public.d1_issuance_observer_work';
const dir = path.resolve(__dirname, '../../migrations');
function withDatabase(work) {
  return f.withDatabase(async db => {
    for (const r of [db.install(), db.command(fs.readFileSync(path.join(dir, '067_d1_automatic_issuance_retirement_rpc.sql'), 'utf8'))]) {
      assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, '');
    }
    const file = path.join(dir, '069_d1_issuance_observer_work.sql'), present = fs.existsSync(file);
    const source = present ? fs.readFileSync(file, 'utf8') : 'begin;\ncommit;';
    const install = (inject = '') => db.command(source.replace(/^begin;$/m, `begin;\n${inject}`));
    const snapshot = () => db.state() + db.sql(`select jsonb_build_array(
      (select jsonb_agg(to_jsonb(w) order by operation_id) from ${table} w),
      (select jsonb_agg(to_jsonb(s) order by namespace) from public.${f.tables[0]} s),
      (select jsonb_agg(to_jsonb(e) order by operation_id) from public.${f.tables[1]} e));`);
    const reject = (call, msg, code, by = role) => {
      const before = snapshot();
      assert.deepEqual(db.command(f.expectState(call, code), by), { status: 1, stdout: 'SET\n', stderr: `ERROR:  ${msg}\n` });
      assert.equal(snapshot(), before);
    };
    const read = call => {
      const result = db.command(select(call), role);
      assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
      assert.match(result.stdout, /^SET\n\{[^\n]+\}\n$/);
      return JSON.parse(result.stdout.split('\n')[1]);
    };
    const event = (n, at, patch) => record(900, n, at, patch);
    const publish = (events, s = scope) => read(commit(0, page(900, events[0].confirmed_at, '0', events), s));
    const proof = (e, s) => ({ ...f.payment(1, { transaction_hash: e.transaction_hash, operation_id: e.operation_id, pool: s.pool }),
      confirmed_at: e.confirmed_at, ledger: e.ledger, memo_hash: e.memo_hash });
    const admit = (e, incident = 'membership', s = scope) => db.json(select(
      `public.d1_prepare_automatic(${args(s)},${c.text(incident)},${jsonb(proof(e, s))})`), role).request_id;
    function journal(n, e, request, s) {
      const d = db.scenario(), by = (name, body) => db.json(select(f.rpc(request, `d1_${name}`, body, s)), role);
      const advance = (ledger, records = [], from = '0', at = db.confirm(0)) => {
        const p = d.page(at, ledger, from, records);
        d.discovery(n, at, ledger, []);
        by('record_transaction_page', { p_page: p });
        if (records.length) by('record_transaction_page', { p_page: d.page(at, ledger, p.to_cursor) });
        return { sequence: ledger, hash: p.ledger_hash, closedAt: at };
      };
      const reserve = () => { by('register_issuance_intent'); by('reserve_issuance_sequence', { p_observed_account_sequence: '10' }); };
      const hash = c.hash(1000 + n);
      const attempt = () => {
        const anchor = advance(900), at = anchor.closedAt, expiresAt = Math.min(at + 30, e.confirmed_at + 300);
        by('save_unsigned_transaction', { p_unsigned_xdr: 'AAAA', p_transaction_hash: hash });
        const commitment = by('record_issuance_fee_commitment', { p_issuance_fee_stroops: '100', p_future_refund_fee_stroops: '300' });
        const donation = { donor: f.donor, asset: { type: 'native' }, amountStroops: '20000000',
          operationId: e.operation_id, transactionHash: e.transaction_hash, confirmedAt: e.confirmed_at };
        const networkPassphrase = 'Test SDF Network ; September 2015';
        const { snapshot_hash } = by('record_initial_financial_observation', { p_snapshot: {
          kind: 'd1_initial_financial_snapshot', revision: 1, namespace: s.namespace, network: 'TESTNET', pool: s.pool,
          requestId: request, observedAt: at, expiresAt, anchor, commitment, creation: {}, originalDonation: donation,
          historyState: by('load_transaction_history_state'), creditState: by('load_operating_credit_state'),
          account: { pool: s.pool, networkPassphrase, anchor, sequence: '10', baseFee: '100' }, obligations: { donations: [donation] },
          unissuedRefundOperationIds: [], unissuedRefundFeeStroops: '0', budget: { otherFutureFees: '0', transactionFee: '100', newFutureRefundFee: '300' },
        } });
        by('record_signed_transaction', { p_snapshot_hash: snapshot_hash, p_signed_xdr: 'AQID' });
        by('claim_submission_attempt', { p_snapshot_hash: snapshot_hash, p_attempt_id: f.id(n) });
      };
      let inclusion;
      const outcome = (failed = false) => {
        const at = db.confirm(0);
        inclusion = d.observation(n, at, 901, hash, s.pool, '11', 14);
        if (failed) { inclusion.outcome = 'failed'; inclusion.raw.transaction.successful = false; }
        inclusion.context.anchor = { sequence: 902, hash: c.hash(902), closedAt: at };
        advance(902, [inclusion], '0', at);
        return by('record_issuance_outcome', { p_observed_outcome: { kind: 'd1_initial_issuance_outcome', revision: 1,
          observation: inclusion, outcome: inclusion.outcome, claimableBalanceId: failed ? null : '00000000' + c.hash(n) } });
      };
      const retire = () => db.json(select(`public.d1_retire_automatic_issuance_sequence(${args(s)},${c.text(request)},${jsonb({
        namespace: s.namespace, pool: s.pool, networkPassphrase: 'Test SDF Network ; September 2015',
        anchor: advance(903, [], inclusion.pagingToken), sequence: '12', lastModifiedLedger: 901,
      })})`), role);
      return { reserve, attempt, outcome, retire };
    }
    await work({ ...db, present, install, snapshot, reject, read, event, publish, proof, admit, journal });
  });
}
module.exports = { ...f, withDatabase, pick, report, table };
