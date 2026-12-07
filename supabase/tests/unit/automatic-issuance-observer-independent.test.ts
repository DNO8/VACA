import { deepStrictEqual as eq, notStrictEqual, ok, rejects, throws } from 'node:assert/strict';
import { createAutomaticIssuanceObserver as bind } from '../../functions/d1-custody/automatic-issuance-observer.ts';
import type { DiscoveryRecord } from '../../functions/d1-custody/discovery.ts';
import type { HorizonDiscoverySource } from '../../functions/d1-custody/discovery-source.ts';
import { CustodyError } from '../../functions/d1-custody/handler.ts';
import { horizon, scope } from '../fixtures/automatic-issuance-observer.ts';

type Read = HorizonDiscoverySource['readPage'];
type Context = Parameters<Read>[0];
type Batch = Awaited<ReturnType<Read>>;
type Data = Record<string, unknown>;
const load = 'd1_load_issuance_observer', commit = 'd1_commit_issuance_observer_page';
const identity = { p_actor: scope.actor, p_namespace: scope.namespace, p_pool: scope.pool };
const bootstrap = { ...scope, kind: 'd1_issuance_observer_state', revision: 1, first_ledger: 9, version: '0', cursor: '0', coverage_complete: false, checkpoint: null };
const digest = 'ea'.repeat(32), max = '18446744073709551615';
const token = (l: number, tx: number, op: number) => String((BigInt(l) << 32n) + (BigInt(tx) << 12n) + BigInt(op));
function row(l = 8, i = 1, at = 800): DiscoveryRecord {
  const id = token(l, 1, i);
  return { paging_token: id, operation_id: id, ledger: l, transaction_hash: '21'.repeat(32), operation: { kind: 'incoming_payment', sdk_type: 1, donor: scope.actor, source: scope.actor, pool: scope.pool, amount: '0.0000001', asset: { type: 'native' }, confirmed_at: at, memo: { type: 'hash', value: digest }, raw: { operation: {}, transaction: {} } } };
}
function batch(rows: DiscoveryRecord[] = [row()], from = '0'): Batch {
  return { complete: rows.length === 0, page: { revision: 1, through_ledger: 10, closed_at: 1000, ledger_hash: '23'.repeat(32), from_cursor: from, to_cursor: rows.at(-1)?.paging_token ?? from, records: rows } };
}
type Wire = { through_ledger: number; closed_at: number; ledger_hash: string; to_cursor: string; complete: boolean };
function ack(p: Wire, version: string) {
  const { through_ledger, closed_at, ledger_hash, to_cursor: cursor } = p;
  return { ...bootstrap, version, cursor, coverage_complete: p.complete, checkpoint: { through_ledger, closed_at, ledger_hash, cursor } };
}
function err(status = 503) {
  const code = status === 400 ? 'invalid_request' : 'automatic_issuance_observer_unavailable';
  return (e: unknown) => e instanceof CustodyError && e.status === status && e.code === code && e.message === code;
}
function frozen(x: unknown) {
  if (x && typeof x === 'object') { ok(Object.isFrozen(x)); for (const child of Object.values(x)) frozen(child); }
}
// Keep the server oracle deliberately small. Never reject inside the mock for a malformed page:
// a fake rejection could mask a call the adapter was required not to make.
function rig(b = batch(), start: Data = structuredClone(bootstrap)) {
  const calls: string[] = [], writes: Data[] = [], loads: Data[] = [], reads: Context[] = [];
  const h = { stored: start, loaded: () => structuredClone(h.stored) as unknown, after: (s: Data): unknown => s, source: (() => Promise.resolve(b)) as Read };
  const client = { async rpc(name: string, args: Data) {
    calls.push(name);
    if (name === load) { loads.push(args); return { error: null, data: h.loaded() }; }
    writes.push(args);
    if (name !== commit) throw Error('unexpected RPC');
    h.stored = ack(args.p_page as Wire, String(BigInt(String(h.stored.version)) + 1n));
    return { error: null, data: h.after(structuredClone(h.stored)) };
  } };
  const src = { readPage(c: Context) { calls.push('read'); reads.push(c); return h.source(c); } };
  const input = { ...scope }, run = bind(input, { client, source: src });
  return { h, calls, writes, loads, reads, run, input, src, client };
}
const round = [load, 'read', commit];

Deno.test('S2/S5/S7: canonical unsigned Horizon flow; ambiguous write resumes from fresh 068 state', async () => {
  const f = horizon(), r = rig();
  r.h.source = f.source.readPage.bind(f.source);
  r.input.actor = scope.pool; r.input.pool = scope.actor; r.input.namespace = 'changed';
  r.client.rpc = () => { throw Error('late replacement'); }; r.src.readPage = () => { throw Error('late replacement'); };
  r.h.after = () => { throw Error('ack lost after persistence'); };
  await rejects(r.run, err()); eq(r.calls, round); eq(r.loads, [identity]);
  const first = { revision: 1, from_cursor: '0', to_cursor: f.from, through_ledger: 9, ledger_hash: 'a'.repeat(64), closed_at: 1009, complete: false, records: f.projected };
  eq(f.projected.map(x => [x.type, x.ledger, x.memo_hash]), [ ['incoming_payment',8,'b'.repeat(64)], ['incoming_payment',9,'b'.repeat(64)], ['outgoing_payment',9,null], ['quarantined',9,null], ['account_created',9,null], ['incoming_payment',9,null] ]);
  eq(r.writes, [{ ...identity, p_version: '0', p_page: first }]); frozen(r.writes[0]); eq(r.h.stored, ack(first, '1'));
  let reply: Data = {}; r.h.after = s => (reply = s);
  const result = await r.run(); eq(r.calls, [...round, ...round]); eq(f.queue.length, 0); eq(r.loads, [identity, identity]);
  eq(r.reads, [{ pool: scope.pool, firstLedger: 9, checkpoint: null }, { pool: scope.pool, firstLedger: 9, checkpoint: ack(first, '1').checkpoint }]);
  const second = { ...first, from_cursor: f.from, complete: true, records: [] };
  eq(r.writes[1], { ...identity, p_version: '1', p_page: second }); eq(result, ack(second, '2')); frozen(result);
  notStrictEqual(result, reply); notStrictEqual(result.checkpoint, reply.checkpoint); (reply.checkpoint as Data).closed_at = 0; eq(result.checkpoint?.closed_at, 1009);
});

Deno.test('S5/S7: exact 50, max uint64 TOID, memo discrimination, independent immutable snapshots', async () => {
  const rows = Array.from({length:50}, (_, i) => row(4294967295, i + 1, 253402300799));
  rows[49].operation_id = rows[49].paging_token = max;
  const memos = [{type:'return',value:digest},{type:'id',value:max},{type:'text',value:digest},{type:'none',value:null},{type:'hash',value:digest}];
  rows.forEach((x,i) => { x.operation.memo = {...memos[i%5]}; });
  const prior = ack({ ...batch().page, through_ledger: 9, ledger_hash: '12'.repeat(32), closed_at: 999, complete: true, to_cursor: '0' }, '9223372036854775806');
  const b = batch(rows); b.page.through_ledger = 4294967295; b.page.closed_at = 253402300799;
  const r = rig(b, structuredClone(prior)); r.h.loaded = () => prior;
  r.h.source = c => { notStrictEqual(c.checkpoint, prior.checkpoint); frozen(c); prior.checkpoint.closed_at = 11; prior.version = '1'; return Promise.resolve(b); };
  const result = await r.run(); eq(result.version, '9223372036854775807'); eq(r.calls, round); eq(r.writes[0].p_version,'9223372036854775806');
  const p = r.writes[0].p_page as {records: Data[]}; frozen(p); eq(p.records, rows.map((x,i) => ({ type:'incoming_payment', ledger:x.ledger, confirmed_at:253402300799, paging_token:x.paging_token, operation_id:x.operation_id, transaction_hash:x.transaction_hash, memo_hash:i%5===4 ? digest : null })));
  rows[49].operation.memo.value = 'altered'; rows.pop(); eq(p.records.length,50); eq(p.records[49].memo_hash,digest); eq(result.cursor,max);
  r.h.loaded = () => structuredClone(r.h.stored); await rejects(r.run,err()); eq(r.calls,[...round,load]);
});

Deno.test('S5: invalid caller, load state and accessors stop before the next port', async () => {
  let hits = 0; const r = rig();
  throws(() => bind(Object.defineProperty({...scope}, 'namespace', { get() { hits++; return scope.namespace; } }), { client:r.client, source:r.src }),err());
  await rejects(() => Reflect.apply(r.run, undefined, [{}]),err(400)); eq(r.calls,[]);
  const saved = ack({ ...batch().page, complete:false },'3');
  const bad: unknown[] = [ {...bootstrap, cursor:'1'}, {...bootstrap, coverage_complete:true}, {...saved, actor:scope.pool}, {...saved, version:'03'}, {...saved, version:'9223372036854775808'}, {...saved, cursor:max}, {...saved, checkpoint:{...saved.checkpoint, through_ledger:8}}, Object.assign({...saved},{[Symbol()]:1}), Object.defineProperty({...saved},'version',{enumerable:false}), {...saved, checkpoint:Object.defineProperty({...saved.checkpoint},'cursor',{get(){hits++;return saved.cursor;}})} ];
  for (const [i,x] of bad.entries()) { const t = rig(), before = JSON.stringify(t.h.stored); t.h.loaded = () => x; await rejects(t.run,err(),`load ${i}`); eq(t.calls,[load]); eq(JSON.stringify(t.h.stored),before); }
  eq(hits,0); eq(JSON.stringify(r.h.stored),JSON.stringify(bootstrap));
});

Deno.test('S2/S5/S7: reject entire bad source page before commit, including otherwise ignored rows', async () => {
  let hits = 0;
  async function bad(label: string, b: Batch, start?: Data) {
    const r = rig(b,start), before = JSON.stringify(r.h.stored); await rejects(r.run,err(),label); eq(r.calls,[load,'read'],label); eq(r.writes.length,0,label); eq(JSON.stringify(r.h.stored),before,label);
  }
  function one(id: string, l = 8) { const x = row(l); x.operation_id = x.paging_token = id; return batch([x]); }
  for (const [label,b] of Object.entries({ fiftyOne:batch(Array.from({length:51},(_,i)=>row(8,i+1))), txZero:one(token(8,0,1)), opZero:one(token(8,1,0)), leadingZero:one('0'+token(8,1,1)), wrongLedger:one(token(9,1,1)), duplicate:batch([row(),row()]), descending:batch([row(8,2),row()]), sameLedgerTime:batch([row(),row(8,2,801)]), timeRegression:batch([row(),row(9,1,799)]), headTime:batch([row(10,1,999)]), future:batch([row(9,1,1001)]) })) await bad(label,b);
  const mutations: [string,(b:Batch)=>void][] = [ ['short complete', b=>{b.complete=true;}], ['from', b=>{b.page.from_cursor=token(7,1,1);}], ['to', b=>{b.page.to_cursor=token(8,1,2);}], ['closed above max', b=>{b.page.closed_at=253402300800;}], ['id mismatch', b=>{b.page.records[0].operation_id=token(8,2,1);}], ['ignored below-floor return hash', b=>{b.page.records[0].operation.memo={type:'return',value:'bad'};}], ['memo id above uint64', b=>{b.page.records[0].operation.memo={type:'id',value:'18446744073709551616'};}], ['hidden row field', b=>{Object.defineProperty(b.page.records[0],'ledger',{enumerable:false});}], ['array symbol', b=>{Object.defineProperty(b.page.records,Symbol(),{value:true});}], ['array getter', b=>{const x=b.page.records[0];Object.defineProperty(b.page.records,'0',{get(){hits++;return x;}});}], ['memo getter', b=>{Object.defineProperty(b.page.records[0].operation.memo,'value',{get(){hits++;return digest;}});}], ['page getter', b=>{Object.defineProperty(b.page,'closed_at',{get(){hits++;return 1000;}});}] ];
  for (const [label,mutate] of mutations) { const b=batch(); mutate(b); await bad(label,b); }
  const atFloor = batch([]); atFloor.page.through_ledger = 9;
  const belowFloor = structuredClone(atFloor); belowFloor.page.through_ledger = 8;
  const control = rig(atFloor);
  eq(await control.run(), ack({ ...atFloor.page, complete: true }, '1')); eq(control.calls, round);
  await bad('empty bootstrap head below floor', belowFloor);
  const empty=batch([]); empty.complete=false; await bad('empty incomplete',empty);
  const two=batch([row(),row(9)]); two.page.records[1].transaction_hash='bad'; await bad('do not commit valid prefix',two);
  const prior=ack({ ...batch().page, through_ledger:9,closed_at:900,ledger_hash:'cd'.repeat(32),complete:true },'2');
  await bad('old ledger after complete',batch([row(9,1,900)],prior.cursor),prior);
  const next=batch([],prior.cursor); next.page.closed_at=900; await bad('higher head same time',next,prior);
  next.page.closed_at=1000; next.page.ledger_hash=prior.checkpoint.ledger_hash; await bad('higher head same hash',next,prior);
  eq(hits,0);
});

Deno.test('S5/S7: no acknowledgement by approximation, no internal replay or readback',async()=>{
  let hits=0;
  const changes: Record<string,(s:Data)=>unknown>={ version:s=>({...s,version:'2'}), actor:s=>({...s,actor:scope.pool}), namespace:s=>({...s,namespace:'00000000-0000-4000-8000-000000000099'}), pool:s=>({...s,pool:scope.actor}), floor:s=>({...s,first_ledger:8}), complete:s=>({...s,coverage_complete:true}), cursor:s=>({...s,cursor:token(8,1,2),checkpoint:{...(s.checkpoint as Data),cursor:token(8,1,2)}}), ledger:s=>({...s,checkpoint:{...(s.checkpoint as Data),through_ledger:11}}), hash:s=>({...s,checkpoint:{...(s.checkpoint as Data),ledger_hash:digest}}), time:s=>({...s,checkpoint:{...(s.checkpoint as Data),closed_at:1001}}), descriptor:s=>Object.defineProperty(s,'version',{get(){hits++;return '1';}}), extra:s=>({...s,events:[]}) };
  for(const [label,change] of Object.entries(changes)){const r=rig();r.h.after=change;await rejects(r.run,err(),label);eq(r.calls,round,label);eq(r.h.stored.version,'1',label);}
  eq(hits,0);
});
