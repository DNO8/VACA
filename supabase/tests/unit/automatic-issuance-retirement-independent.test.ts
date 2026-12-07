import assert from 'node:assert/strict';
import { rig, load, commit, journals, uuid } from '../fixtures/automatic-issuance-retirement-independent.ts';
const unavailable = { code: 'automatic_issuance_retirement_unavailable', status: 503 };
const ready = [load, ...journals, 'd1_load_discovery_state', 'income', 'd1_record_discovery_page', 'clock', 'd1_load_transaction_history_state', 'history', 'd1_record_transaction_page', 'd1_load_discovery_state', 'account', 'clock', commit];

Deno.test('load-only receipt validates every binding and detaches before returning', async () => {
  for (const k of ['request_id','namespace','pool','nested','projection','toJSON','getter','ok']) {
    const f = rig(), r = structuredClone(f.receipt); let hooks = 0;
    f.state.saved = r; f.state.owner = uuid(999);
    if (k === 'request_id' || k === 'namespace') r[k] = uuid(70);
    if (k === 'pool') r.pool = f.scope.actor;
    if (k === 'nested') r.observation.namespace = uuid(71);
    if (k === 'projection') r.observation.lastModifiedLedger = 9;
    if (k === 'toJSON') Object.defineProperty(r.observation, 'toJSON', { value: () => ++hooks });
    if (k === 'getter') Object.defineProperty(r.inclusion, 'hash', { get: () => ++hooks });
    const before = f.state.owner;
    if (k === 'ok') {
      const o = await f.run(); assert.deepEqual(o, { phase:'retired', request_id:f.scope.request_id, receipt:r });
      assert(o.phase === 'retired'); assert(Object.isFrozen(o.receipt.observation.anchor));
      r.observation.anchor.sequence++; assert.equal(o.receipt.observation.anchor.sequence, 12);
    } else await assert.rejects(f.run(), unavailable);
    assert.deepEqual(f.calls, [load]); assert.equal(f.state.owner, before); assert.equal(hooks, 0);
  }
});
Deno.test('documented held results and invalid SDK envelope stop before coverage/account', async () => {
  for (const [mode,phase] of [['no-attempt','attempt_pending'],['unknown','outcome_unknown'],['failed','outcome_failed'],['unsigned','invalid']]) {
    const f = rig(mode), before = structuredClone(f.state);
    if (mode === 'unsigned') await assert.rejects(f.run(), unavailable);
    else assert.deepEqual(await f.run(), { phase, request_id:f.scope.request_id });
    assert.equal(f.overrideCalls(),0);
    assert.deepEqual(f.calls, [load,...journals]); assert.deepEqual(f.state,before);
  }
});
Deno.test('bounded coverage and freshness including expiry during account read', async () => {
  for (const mode of ['income','history','same-head','stale','ages-out']) {
    const f = rig(mode); const result = await f.run();
    assert.deepEqual(result, { phase:mode === 'history' ? 'history_pending':'discovery_pending', request_id:f.scope.request_id });
    assert.equal(f.state.income,1); assert.equal(f.state.history,Number(['history','ages-out'].includes(mode)));
    assert.equal(f.calls.filter(n => n === 'account').length, Number(mode === 'ages-out'));
    assert.equal(f.state.saved,null); assert.equal(f.state.owner,f.scope.request_id); assert(!f.calls.includes(commit));
  }
});
Deno.test('bound ports, first commit once, no failed-write retry, next call loads before expiry checks', async () => {
  for (const mode of ['ok','lost','throw','conflict','bad-reply','revoked']) {
    const f = rig(mode), id = f.scope.request_id, bomb = () => { throw Error('rebound port'); };
    Object.assign(f.scope,{ request_id:uuid(45),pool:f.scope.actor }); Object.assign(f.deps.client,{rpc:bomb});
    Object.assign(f.deps.source!,{readPage:bomb, readAccountAtCheckpoint:bomb, readTransactionPageAtCheckpoint:bomb}); Object.assign(f.deps,{now:bomb});
    const expected = { phase:'retired',request_id:id,receipt:f.receipt };
    if (mode === 'ok') assert.deepEqual(await f.run(),expected);
    else await assert.rejects(f.run(), mode === 'conflict' ? {code:'automatic_issuance_retirement_conflict',status:409} : mode === 'revoked' ? {code:'unauthorized_issuance_service_scope',status:403} : unavailable);
    assert.deepEqual(f.calls, mode === 'revoked' ? ready.slice(0,ready.indexOf('history')) : ready);
    assert.equal(f.state.owner,['ok','lost','bad-reply'].includes(mode) ? '' : id);
    if (f.state.saved !== null) { f.state.owner=uuid(98); assert.deepEqual(await f.run(),expected); assert.deepEqual(f.calls,[...ready,load]); assert.equal(f.state.owner,uuid(98)); }
    assert.equal(f.overrideCalls(),0);
  }
});
