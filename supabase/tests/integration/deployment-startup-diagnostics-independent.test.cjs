const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const test = require('node:test');
async function factory() {
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const source = fs.readFileSync('supabase/functions/d1-custody/deployment-startup-diagnostics.ts', 'utf8');
  const module = new vm.SourceTextModule(stripTypeScriptTypes(source), { context });
  await module.link(() => { throw Error('Unexpected import'); });
  await module.evaluate({ timeout: 1000 });
  return module.namespace.createManualStartupDiagnostics;
}
const line = stage => `d1_manual_startup_failure stage=${stage} category=construction`;
test('S7: nested failure reports once; sink failure preserves thrown identity without inspection', async () => {
  const create = await factory();
  let inspected = 0;
  const trap = () => { inspected++; throw Error('PRIVATE_SENTINEL'); };
  const original = new Proxy(Object.create(null), {
    get: trap, getPrototypeOf: trap, ownKeys: trap,
    getOwnPropertyDescriptor: trap, has: trap,
  });
  for (const sinkFails of [false, true]) {
    const logs = [];
    const run = create(value => { logs.push(value); if (sinkFails) throw original; });
    let caught;
    try {
      run('manual_factory', () => run('client_construction', () =>
        run('sdk_client', () => { throw original; })));
    } catch (value) { caught = value; }
    assert.equal(caught, original);
    assert.deepEqual(logs, [line('sdk_client')]);
    assert.equal(inspected, 0);
  }
});
test('S7: arbitrary runtime stages never coerce, inspect or leak into fallback logs', async () => {
  const create = await factory();
  let inspected = 0;
  const trap = () => { inspected++; throw Error('PRIVATE_STAGE'); };
  const proxy = new Proxy(Object.create(null), { get: trap, getPrototypeOf: trap, ownKeys: trap });
  const stages = ['', '__proto__', 'constructor', 'toString', 'PRIVATE_STAGE\ncategory=secret',
    undefined, null, 0, false, Symbol('PRIVATE_STAGE'), proxy];
  const thrown = [undefined, null, 0, false, 'PRIVATE_THROWN', Symbol('PRIVATE_THROWN'), proxy];
  for (const stage of stages) for (const error of thrown) {
    const logs = [];
    let caught = false;
    const run = create(value => logs.push(value));
    try { run(stage, () => { throw error; }); }
    catch (value) { caught = true; assert.equal(value, error); }
    assert.equal(caught, true);
    assert.deepEqual(logs, [line('manual_factory')]);
  }
  assert.equal(inspected, 0);
});
test('S7: successful calls preserve results and leave the failure budget unused', async () => {
  const create = await factory();
  const logs = [];
  const run = create(value => logs.push(value));
  for (const value of [undefined, null, false, 0, '', Object.freeze({})]) {
    assert.equal(run('host_construction', () => value), value);
  }
  assert.deepEqual(logs, []);
  const original = Object.freeze({});
  try { run('host_construction', () => { throw original; }); }
  catch (value) { assert.equal(value, original); }
  assert.deepEqual(logs, [line('host_construction')]);
});
