// Relational evidence only: opaque synthetic bytes are not SDK or chain proof.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');
const f = require('./automatic-issuance-retirement-rpc.cjs');
const { role, scope, select, jsonb, canonical: c } = f;
const target = path.resolve(__dirname, '../../migrations/070_d1_automatic_successor_evidence.sql');
const name = 'd1_load_automatic_successor_evidence';
const scopeArgs = s => [s.actor, s.namespace, s.pool].map(c.text).join(',');
const load = (id, s = scope) => `public.${name}(${scopeArgs(s)},${c.text(id)})`;
const hash = (value, encoding) => createHash('sha256').update(value, encoding).digest('hex');
const networkPassphrase = 'Test SDF Network ; September 2015';
const anchor = (sequence, closedAt) => ({ sequence, closedAt, hash: c.hash(sequence) });
const included = tx => ({ sequence: tx.ledger, closedAt: tx.closedAt, hash: tx.ledgerHash });
const digest = value => `encode(sha256(convert_to((${value})::text,'UTF8')),'hex')`;

const withDatabase = work => f.withDatabase(async (db, installRetirement) => {
  const installed = installRetirement();
  if (installed.status !== 0 || installed.stderr) throw new Error(JSON.stringify(installed));
  const d = db.scenario(), at = db.confirm(), currentScope = { ...scope, actor: c.key(73) };
  db.sql(f.changeScope('enroll', currentScope));
  const tx = (n, ledger, type, source, sequence = '1', bytes = 'AQID') => {
    const r = d.observation(41, at, ledger, c.hash(n), source, sequence, type);
    r.envelopeXdr = r.raw.transaction.envelope_xdr = bytes;
    return r;
  };
  const admit = (n, ledger, s = scope) => {
    const payment = tx(n, ledger, 1, f.donor);
    Object.assign(payment.raw.transaction, { memo_type: 'hash', memo: Buffer.from(f.memo, 'hex').toString('base64') });
    const operationId = String(BigInt(payment.pagingToken) + 1n), amount = '2.0000000', asset = { type: 'native' };
    const raw = { id: operationId, paging_token: operationId, transaction_hash: payment.transactionHash, transaction_successful: true,
      source_account: f.donor, created_at: payment.raw.transaction.created_at, type_i: 1, type: 'payment',
      from: f.donor, to: scope.pool, amount, asset_type: 'native' };
    const op = { paging_token: operationId, operation_id: operationId, transaction_hash: payment.transactionHash, ledger,
      operation: { kind: 'incoming_payment', pool: scope.pool, donor: f.donor, asset, amount, sdk_type: 1, source: f.donor,
        confirmed_at: at, memo: { type: 'hash', value: f.memo }, raw: { operation: raw, transaction: payment.raw.transaction } } };
    const proof = { ...f.payment(op.operation_id, { pool: scope.pool, transaction_hash: payment.transactionHash }),
      confirmed_at: at, ledger, memo_hash: f.memo };
    const request = db.json(select(`public.d1_prepare_automatic(${scopeArgs(s)},${c.text(f.request(at).incident_id)},${jsonb(proof)})`), role).request_id;
    const call = (op, args) => f.rpc(request, `d1_${op}`, args, s);
    return { request, scope: s, payment, op, proof, call, by: (op, args) => db.json(select(call(op, args)), role) };
  };
  const admin = (op, tail = '') => `public.d1_${op}('${scope.namespace}','${c.admin}'${tail})`;
  const state = (...payments) => {
    const captures = payments.map(p => `public.d1_capture_donor_payment('${scope.namespace}','${scope.pool}',
      '${p.proof.transaction_hash}','${p.proof.operation_id}','${f.donor}') - 'dbReadAt'`);
    const read = `jsonb_build_array(${[admin('load_transaction_history_state'), f.active(scope), ...captures].join(',')})`;
    return db.sql(select(digest(read)), role);
  };
  // Boundary-only oracle: public history, visible request journals and ownership.
  // Full donor capture duplicates every page/receipt/record and has its own 4 MiB cap.
  // These reads use the fixture's actual registered admin, not a revoked service actor.
  const boundedState = (payments, issues) => {
    const history = db.json(select(admin('load_transaction_history_state')), role);
    assert.equal(history.record_count, 1000);
    assert.equal(history.coverage_complete, true);
    const records = [];
    let cursor = '0', exhausted = false;
    for (let page = 0; page < 10; page++) {
      const reply = db.json(select(admin('list_transaction_records', `,${c.text(cursor)},100`)), role);
      assert.deepEqual(reply.history_state, history);
      assert.equal(reply.from_cursor, cursor);
      assert.ok(Array.isArray(reply.records) && reply.records.length > 0 && reply.records.length <= 100);
      for (const record of reply.records) {
        assert.ok(BigInt(record.pagingToken) > BigInt(cursor));
        cursor = record.pagingToken;
        records.push(record);
      }
      assert.equal(reply.next_cursor, cursor);
      assert.equal(typeof reply.has_more, 'boolean');
      if (!reply.has_more) { exhausted = true; break; }
    }
    assert.equal(exhausted, true);
    assert.equal(records.length, 1000);
    assert.equal(cursor, history.checkpoint.cursor);
    const discovery = db.json(select(admin('list_discovery_operations', ",'0',100")), role);
    assert.equal(discovery.records.length, 3);
    assert.equal(discovery.has_more, false);
    const journalReads = payments.flatMap(p => ['load_unsigned_transaction', 'load_issuance_fee_commitments',
      'load_signed_transaction', 'load_submission_attempt', 'load_issuance_outcome']
      .map(op => `public.d1_${op}(${c.text(p.request)},${c.text(c.admin)})`));
    for (const issue of issues) journalReads.push(`public.d1_load_initial_financial_observation(
      ${c.text(issue.p.request)},${c.text(c.admin)},${digest(jsonb(issue.snapshot))})`);
    const journals = db.json(select(`jsonb_build_array(${journalReads.join(',')})`), role);
    const owner = db.json(select(`jsonb_build_array(${f.active(scope)})`), role)[0];
    return hash(JSON.stringify({ history, records, discovery, journals, owner }));
  };
  const pages = (head, transactions = [], operations = [], terminal = true) => {
    const h = db.json(select(admin('load_transaction_history_state')), role);
    const calls = (name, cursor, items, token, size) => {
      const out = [];
      for (let i = 0; i < items.length; i += size) {
        const records = items.slice(i, i + size), to = records.at(-1)[token];
        out.push(admin(name, ',' + jsonb({ ...d.page(at, head, cursor, records), to_cursor: to })));
        cursor = to;
      }
      if (terminal) out.push(admin(name, ',' + jsonb(d.page(at, head, cursor))));
      return out;
    };
    for (const r of transactions) r.context.anchor = anchor(head, at);
    return [...calls('record_discovery_page', h.income_state.checkpoint?.cursor ?? '0', operations, 'paging_token', 40),
      ...calls('record_transaction_page', h.checkpoint?.cursor ?? '0', transactions, 'pagingToken', 40)];
  };
  const advance = (...args) => { for (const call of pages(...args)) db.sql(select(call), role); };
  const build = (p, n, sequence, ledger, bytes = 'AQID') => {
    const intent = p.by('register_issuance_intent');
    const originalDonation = { donor: f.donor, asset: p.proof.asset, amountStroops: '20000000', operationId: p.proof.operation_id,
      transactionHash: p.proof.transaction_hash, confirmedAt: at };
    const reservation = p.by('reserve_issuance_sequence', { p_observed_account_sequence: String(sequence - 1) });
    const record = tx(n, ledger, 14, scope.pool, String(sequence), bytes);
    p.by('save_unsigned_transaction', { p_unsigned_xdr: 'AAAA', p_transaction_hash: record.transactionHash });
    const commitment = p.by('record_issuance_fee_commitment', { p_issuance_fee_stroops: '100', p_future_refund_fee_stroops: String(200 + sequence) });
    const historyState = p.by('load_transaction_history_state'), target = historyState.checkpoint;
    const head = anchor(target.through_ledger, at), attempt = f.id(n);
    const snapshot = { kind: 'd1_initial_financial_snapshot', revision: 1, namespace: scope.namespace, network: 'TESTNET', pool: scope.pool,
      requestId: p.request, anchor: head, observedAt: at, expiresAt: at + 30, commitment, historyState,
      creditState: p.by('load_operating_credit_state'), creation: {}, originalDonation,
      account: { pool: scope.pool, networkPassphrase, anchor: head, sequence: String(sequence - 1), baseFee: '100' },
      obligations: { donations: [originalDonation] }, unissuedRefundOperationIds: [], unissuedRefundFeeStroops: '0',
      budget: { otherFutureFees: '0', transactionFee: '100', newFutureRefundFee: commitment.future_refund_fee_stroops } };
    return { p, intent, reservation, record, commitment, snapshot, attempt, envelope: hash(bytes, 'base64'), bytes };
  };
  const signFirst = issue => {
    const { p, snapshot, bytes, attempt } = issue;
    const { snapshot_hash } = p.by('record_initial_financial_observation', { p_snapshot: snapshot });
    issue.signed = p.by('record_signed_transaction', { p_snapshot_hash: snapshot_hash, p_signed_xdr: bytes });
    issue.claim = p.by('claim_submission_attempt', { p_snapshot_hash: snapshot_hash, p_attempt_id: attempt }).attempt;
  };
  const seedSecond = (issue, first) => {
    // Public RPCs create the preparation, intent, active owner, unsigned journal, fee,
    // outcome and retirement. Only the three rows blocked by legacy 028/029 are seeded.
    const { p, snapshot, record, envelope, bytes, attempt, reservation } = issue;
    const snapshotHash = db.sql(select(digest(jsonb(snapshot))));
    const common = { request_id: p.request, transaction_hash: record.transactionHash, reservation,
      snapshot_hash: snapshotHash, envelope_hash: envelope };
    const signed = { ...first.signed, ...common, authorized_by: p.scope.actor, signed_xdr: bytes };
    const claim = { ...first.claim, ...common, authorized_by: p.scope.actor, attempt_id: attempt, claimed_at: db.confirm(0) };
    const receipt = { kind: snapshot.kind.replace('snapshot', 'observation'), revision: 1, namespace: scope.namespace,
      pool: scope.pool, network: 'TESTNET', request_id: p.request, transaction_hash: record.transactionHash,
      authorized_by: p.scope.actor, snapshot_hash: snapshotHash, snapshot };
    db.sql(`insert into public.d1_initial_financial_observations values ('${p.request}','${snapshotHash}',${jsonb(receipt)});
      insert into public.d1_signed_transactions values ('${p.request}','${snapshotHash}',${jsonb(signed)});
      insert into public.d1_submission_attempts values ('${p.request}','${attempt}',${jsonb(claim)});`);
  };
  const outcome = (i, cb) => i.p.call('record_issuance_outcome', { p_observed_outcome: {
    kind: 'd1_initial_issuance_outcome', revision: 1, observation: i.record, outcome: 'success', claimableBalanceId: cb } });
  const retire = (i, head) => f.retireRpc(i.p.request, { namespace: scope.namespace, pool: scope.pool,
    networkPassphrase, anchor: anchor(head, at), sequence: i.record.sequence, lastModifiedLedger: i.record.ledger }, i.p.scope);
  const entry = (i, receipt, head) => ({ request_id: i.p.request, actor: i.p.scope.actor,
    payment: { operation_id: i.p.proof.operation_id, transaction_hash: i.p.proof.transaction_hash },
    allocation: { asset: i.p.proof.asset, amount_stroops: '20000000', beneficiary: f.beneficiary, deadline: at + 300 },
    issuance: { transaction_hash: i.record.transactionHash, envelope_hash: i.envelope, sequence: i.record.sequence,
      attempt_id: i.attempt, outcome_hash: receipt.outcome_hash, claimable_balance_id: receipt.observed_outcome.claimableBalanceId },
    inclusion: included(i.record), retirement: { ...anchor(head, at), account_sequence: i.record.sequence, last_modified_ledger: i.record.ledger },
    future_refund_fee_stroops: i.commitment.future_refund_fee_stroops });
  const install = () => { if (fs.existsSync(target)) db.sql(fs.readFileSync(target, 'utf8')); };
  await work({ ...db, install, at, currentScope, tx, admit, admin, state, boundedState, pages, advance, build, signFirst, seedSecond, outcome, retire, entry });
});
module.exports = { ...f, withDatabase, load, name, anchor, digest };
