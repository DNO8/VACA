const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyRetainedSchema } = require('./fixtures/retained-schema-loader.cjs');

const fixtures = path.join(__dirname, 'fixtures');
const first = 'retained-014.sql';
const second = 'retained-20261011060218.sql';

test('applies exactly the two main SQL fixture payloads in dependency order', () => {
  const applied = [];
  applyRetainedSchema((name, bytes) => applied.push([name, bytes]));
  assert.deepEqual(applied, [
    ['014.sql', fs.readFileSync(path.join(fixtures, first))],
    ['20261011060218.sql', fs.readFileSync(path.join(fixtures, second))],
  ]);
});

for (const [label, prepareSecond, error] of [
  ['missing', () => {}, { code: 'ENOENT' }],
  ['mismatched', (_, dest) => fs.copyFileSync(path.join(fixtures, first), dest),
    { message: `Retained schema fixture digest mismatch: ${second}` }],
  ['escaping', (root, dest) => {
    const outside = path.join(root, second);
    fs.copyFileSync(path.join(fixtures, second), outside);
    fs.symlinkSync(outside, dest);
  }, { message: `Retained schema fixture is not a regular file: ${second}` }],
]) {
  test(`rejects the ${label} second SQL fixture before either is applied`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retained-schema-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'fixtures');
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(fixtures, first), path.join(dir, first));
    prepareSecond(root, path.join(dir, second));
    const applied = [];
    assert.throws(() => applyRetainedSchema((...entry) => applied.push(entry), dir), error);
    assert.deepEqual(applied, []);
  });
}
