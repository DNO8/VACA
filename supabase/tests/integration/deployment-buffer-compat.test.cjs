const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { Buffer: NodeBuffer } = require('node:buffer');
const source = fs.readFileSync(path.resolve(__dirname,
  '../../functions/d1-custody/deployment-global-compat.ts'), 'utf8');
async function initialize(context) {
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => {
    assert.equal(specifier, 'node:buffer');
    return new vm.SyntheticModule(['Buffer'], function () {
      this.setExport('Buffer', NodeBuffer);
    }, { context });
  });
  await module.evaluate({ timeout: 1000 });
}
const realm = () => vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});
test('compat supplies the native Buffer before use without adding other Node capabilities', async () => {
  const context = realm();
  assert.equal(vm.runInContext('typeof Buffer', context), 'undefined');
  await initialize(context);
  assert.equal(vm.runInContext('Buffer', context), NodeBuffer);
  assert.equal(vm.runInContext('Buffer.from([0, 1, 255]).toString("hex")', context), '0001ff');
  assert.equal(vm.runInContext('global === globalThis', context), true);
  assert.equal(vm.runInContext('typeof process + ":" + typeof require + ":" + typeof fetch', context),
    'undefined:undefined:undefined');
});
test('compat preserves immutable, accessor and explicitly undefined Buffer bindings', async () => {
  for (const kind of ['immutable', 'accessor', 'undefined']) {
    const context = realm(); let reads = 0;
    const descriptor = kind === 'accessor'
      ? { get() { reads++; throw Error('Existing Buffer must not be read'); }, enumerable: true }
      : { value: kind === 'undefined' ? undefined : Object.freeze({ marker: 'existing' }), writable: false };
    Object.defineProperty(context, 'Buffer', { ...descriptor, configurable: false });
    const before = vm.runInContext('Object.getOwnPropertyDescriptor(globalThis, "Buffer")', context);
    await initialize(context); await initialize(context);
    assert.deepEqual(vm.runInContext('Object.getOwnPropertyDescriptor(globalThis, "Buffer")', context), before);
    assert.equal(reads, 0);
  }
});
test('compat Buffer installation is idempotent and does not replace an existing global', async () => {
  const context = realm(), existing = Object.freeze({ marker: 'runtime' });
  Object.defineProperty(context, 'global', { value: existing, configurable: false, writable: false });
  await initialize(context);
  const before = vm.runInContext('Object.getOwnPropertyDescriptor(globalThis, "Buffer")', context);
  assert.equal(before.value, NodeBuffer);
  assert.deepEqual({ writable: before.writable, configurable: before.configurable, enumerable: before.enumerable },
    { writable: true, configurable: true, enumerable: false });
  await initialize(context);
  assert.deepEqual(vm.runInContext('Object.getOwnPropertyDescriptor(globalThis, "Buffer")', context), before);
  assert.equal(vm.runInContext('global', context), existing);
});
