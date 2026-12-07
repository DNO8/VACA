import { deepStrictEqual as equal, notStrictEqual, rejects, throws } from "node:assert/strict";
import { createAutomaticIssuanceObserver as create } from "../../functions/d1-custody/automatic-issuance-observer.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { binding, closed_at, cursor, empty, horizon, initial, ledger_hash, memo_hash, receipt, scope } from "../fixtures/automatic-issuance-observer.ts";

type Ports = Parameters<typeof create>[1];
const load = "d1_load_issuance_observer", commit = "d1_commit_issuance_observer_page";
const unavailable = { name: "Error", message: "automatic_issuance_observer_unavailable", code: "automatic_issuance_observer_unavailable", status: 503 };
const ok = (data: unknown) => ({ data, error: null });
const observation = ({ complete, ...page } = empty()) => ({ page, complete });
let hookCalls = 0;
const bad = () => { hookCalls++; throw new Error("unexpected access"); };
const getter = <T extends object>(obj: T, key: string) => Object.defineProperty(obj, key, { enumerable: true, get: bad });
const noRead = new Error("lost transport acknowledgement");
const projectedArgs = (p_page: unknown = empty(), p_version = "0") => ({ ...binding, p_page, p_version });

function harness() {
  const calls: unknown[] = [], bindingInput = { ...scope };
  let saved: unknown = structuredClone(initial), input: unknown = observation();
  let reply = (..._: unknown[]): unknown => ok(receipt());
  const rpcClient = { async rpc(name: string, args: Record<string, unknown>) {
    equal(this, rpcClient); calls.push([name, args]);
    const result = name === load ? ok(saved) : reply(args);
    return result as { data: unknown; error: unknown };
  } };
  const source = { async readPage(context: unknown) {
    equal(this, source); calls.push(context);
    return input as Awaited<ReturnType<Ports["source"]["readPage"]>>;
  } };
  const ports: Ports = { client: rpcClient, source };
  return { run: () => create(bindingInput, ports), ports, rpcClient, source, calls, bindingInput,
    save(v: unknown) { saved = v; }, page(v: unknown) { input = v; }, ack(fn: typeof reply) { reply = fn; } };
}
const bootstrap = { pool: scope.pool, firstLedger: initial.first_ledger, checkpoint: null };

Deno.test("canonical source preserves short, historical and ignored records, then commits the true empty continuation", async () => {
  const h = horizon(), staged = { ...empty(), to_cursor: h.from, complete: false };
  const finish = empty(h.from), expected = [receipt(staged), receipt(finish, "2")];
  const calls: unknown[] = [];
  let state: unknown = initial;
  const scan = create(scope, { source: h.source, client: { rpc(name, args) {
    const index = calls.length; calls.push([name, args]);
    if (index === 1 || index === 3) {
      const p = args.p_page as { records: unknown[] };
      equal(Object.isFrozen(p) && Object.isFrozen(p.records) && p.records.every(Object.isFrozen), true);
      state = expected[index === 1 ? 0 : 1];
    }
    return Promise.resolve(ok(state));
  } } });
  const first = await scan(); equal(first, expected[0]); equal(h.queue.length, 3);
  equal(await scan(), expected[1]); equal(h.queue.length, 0);
  equal(calls, [[load, binding], [commit, projectedArgs({ ...staged, records: h.projected })],
    [load, binding], [commit, projectedArgs(finish, "1")]]);
  notStrictEqual(first, expected[0]); equal(Object.isFrozen(first), true);
  equal(Object.isFrozen(Object.getOwnPropertyDescriptor(first, "checkpoint")?.value), true);
});

Deno.test("captures validated scope and methods with receiver once; no per-call override or eager IO", async () => {
  for (const scope of [{ actor: "bad" }, { actor: binding.p_pool }, { namespace: "BAD" }, { pool: "bad" }]) {
    const h = harness(); Object.assign(h.bindingInput, scope);
    throws(h.run, unavailable); equal(h.calls, []);
  }
  const h = harness(), scan = h.run(); equal(h.calls, []);
  Object.assign(h.bindingInput, { actor: "ignored", namespace: "ignored", pool: "ignored" });
  Object.assign(h.ports, { client: null, source: null });
  Object.assign(h.rpcClient, { rpc: bad }); Object.assign(h.source, { readPage: bad });
  await rejects(() => Reflect.apply(scan, undefined, [scope]), { message: "invalid_request", status: 400 });
  equal(h.calls, []);
  equal(await scan(), receipt());
  equal(h.calls, [[load, binding], bootstrap, [commit, projectedArgs()]]);
});

Deno.test("strict load stops before source or commit; bootstrap, scope, version and checkpoint are bound", async () => {
  const s = receipt(), c = s.checkpoint;
  for (const malformed of [null, Object.create(initial), getter({ ...initial }, "pool"), { ...initial, toJSON: bad },
    ...[{ actor: scope.pool }, { namespace: "wrong" }, { pool: scope.actor }, { kind: "other" }, { revision: 2 },
      { first_ledger: 0 }, { first_ledger: 1.5 }, { first_ledger: 4294967296 }, { first_ledger: "9" },
      { version: 0 }, { version: "00" }, { version: "1" }, { cursor: "1" }, { coverage_complete: true }].map(p => ({ ...initial, ...p })),
    ...[{ version: "0" }, { version: "9223372036854775808" }, { cursor: cursor(8, 1) }, { coverage_complete: 1 },
      { coverage_complete: false }, ...[{ cursor: "18446744073709551616" }, { cursor: "01" }, { through_ledger: 8 },
        { ledger_hash: "A".repeat(64) }, { closed_at: 253402300800 }, { closed_at: -0 }, { extra: 1 }].map(p => ({ checkpoint: { ...c, ...p } })),
      { checkpoint: getter({ ...c }, "closed_at") }].map(p => ({ ...s, ...p }))]) {
    const h = harness(); h.save(malformed);
    await rejects(h.run(), unavailable); equal(h.calls, [[load, binding]]); equal(hookCalls, 0);
  }
});

Deno.test("checks source envelope, completion, anchors, TOID, memo and ordered edges before writing anything", async () => {
  const base = observation(), row = { paging_token: cursor(9, 1), operation_id: cursor(9, 1), ledger: 9, transaction_hash: ledger_hash,
    operation: { kind: "incoming_payment", pool: scope.pool, donor: scope.actor, asset: { type: "native" }, amount: "1.0000000",
      sdk_type: 1, source: scope.actor, confirmed_at: closed_at, memo: { type: "hash", value: memo_hash }, raw: { operation: {}, transaction: {} } } };
  const page = { ...base.page, to_cursor: row.paging_token, records: [row] };
  for (const malformed of [getter({ ...base }, "complete"), { ...base, complete: false }, { page, complete: true },
    ...[{ from_cursor: cursor(8, 1) }, { to_cursor: "00" }, { to_cursor: cursor(8, 1) }, { revision: 2 },
      { through_ledger: 8 }, { ledger_hash: "bad" }, { closed_at: 1.2 }].map(p => ({ ...base, page: { ...base.page, ...p } })),
    ...[[row, row], Array(51).fill(row), Array(1), getter([row], "0"), [getter({ ...row }, "ledger")],
      [{ ...row, operation: { ...row.operation, kind: "unrecognized" } }],
      [{ ...row, operation: { ...row.operation, memo: getter({ ...row.operation.memo }, "value") } }],
      [{ ...row, operation: { ...row.operation, memo: { type: "hash", value: "bad" } } }],
      [{ ...row, operation: { ...row.operation, confirmed_at: closed_at - 1 } }],
      ...[{ ledger: 8 }, { transaction_hash: "bad" }, { operation_id: cursor(9, 2) },
        { paging_token: cursor(9, 0), operation_id: cursor(9, 0) }].map(p => [{ ...row, ...p }])]
      .map(records => ({ complete: false, page: { ...page, records } }))]) {
    const h = harness(); h.page(malformed);
    await rejects(h.run(), unavailable); equal(h.calls, [[load, binding], bootstrap]); equal(hookCalls, 0);
  }
  const prior = receipt();
  for (const p of [page, { ...base.page, closed_at: closed_at + 1 },
    { ...base.page, through_ledger: 10, closed_at: closed_at + 1 },
    { ...base.page, through_ledger: 10, ledger_hash: memo_hash }]) {
    const h = harness(); h.save(prior); h.page({ page: p, complete: p !== page });
    await rejects(h.run(), unavailable); equal(h.calls, [[load, binding], { ...bootstrap, checkpoint: prior.checkpoint }]);
  }
});

Deno.test("snapshots loaded state, projected page and receipt; keeps CAS version above safe integer exact", async () => {
  const h = harness(), version = "9007199254740993", next = "9007199254740994";
  const current = receipt(empty(), version), ack = receipt(empty(), next), input = observation();
  h.save(current); h.page(input); h.ack(args => {
    current.checkpoint.closed_at++; input.page.closed_at++;
    equal(Object.isFrozen((args as { p_page: { records: unknown[] } }).p_page.records), true);
    return ok(ack);
  });
  const expected = structuredClone(ack), checkpoint = structuredClone(current.checkpoint);
  const result = await h.run()(); ack.checkpoint.closed_at++;
  equal(result, expected); equal(h.calls, [[load, binding], { ...bootstrap, checkpoint }, [commit, projectedArgs(empty(), version)]]);
  const context = h.calls[1] as { checkpoint: object };
  equal(Object.isFrozen(context), true); equal(Object.isFrozen(context.checkpoint), true);
  notStrictEqual(context.checkpoint, current.checkpoint);
});

Deno.test("malformed receipts and explicit/transport failures never cause a second write or readback", async () => {
  const valid = receipt();
  for (const response of [null, getter(ok(valid), "error"), { error: null }, { data: null, error: { code: "40001", message: "issuance_observer_stale" } },
    ...[{ version: "2" }, { first_ledger: 8 }, { actor: scope.pool }, { coverage_complete: false }, { toJSON: bad },
      { checkpoint: { ...valid.checkpoint, ledger_hash: memo_hash } }, { checkpoint: { ...valid.checkpoint, closed_at: closed_at - 1 } },
      { checkpoint: { ...valid.checkpoint, through_ledger: 10 } }, { cursor: cursor(9, 1), checkpoint: { ...valid.checkpoint, cursor: cursor(9, 1) } }]
      .map(p => ok({ ...valid, ...p }))]) {
    const h = harness(); h.ack(() => response);
    await rejects(h.run(), unavailable); equal(h.calls, [[load, binding], bootstrap, [commit, projectedArgs()]]); equal(hookCalls, 0);
  }
  const lost = harness(), scan = lost.run(); lost.ack(() => { lost.save(valid); throw noRead; });
  await rejects(scan, unavailable);
  equal(lost.calls, [[load, binding], bootstrap, [commit, projectedArgs()]]);
  lost.ack(() => ok(receipt(empty(), "2"))); equal(await scan(), receipt(empty(), "2"));
  equal(lost.calls.slice(3), [[load, binding], { ...bootstrap, checkpoint: valid.checkpoint }, [commit, projectedArgs(empty(), "1")]]);
  for (const port of ["load", "source"]) {
    const h = harness();
    if (port === "load") h.rpcClient.rpc = async () => { h.calls.push([load, binding]); throw noRead; };
    else h.source.readPage = async context => { h.calls.push(context); throw new CustodyError("dependency_unavailable", 503); };
    await rejects(h.run(), unavailable); equal(h.calls, port === "load" ? [[load, binding]] : [[load, binding], bootstrap]);
  }
});
