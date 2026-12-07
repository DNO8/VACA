'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { resolveFixtureRuntime } = require('./integration/fixture-runtime.cjs');
const { validateFixturePaths } = require('./fixtures/fixture-paths.cjs');

function layout(t) {
  const root = fs.mkdtempSync('/tmp/vaca-fixture-paths-');
  t.after(() => fs.rmSync(root, { recursive: true }));
  const repo = path.join(root, 'renamed-checkout');
  const toolRoot = path.join(root, 'relocated-toolchain');
  const launcher = path.join(toolRoot, 'run-isolated.cjs');
  const temp = path.join(toolRoot, 'tmp');
  for (const dir of [repo, toolRoot, temp]) fs.mkdirSync(dir, { mode: 0o700 });
  const source = 'throw new Error("This fake launcher must never run");\n';
  fs.writeFileSync(launcher, source, { mode: 0o600 });
  const env = { D1_TOOL_ROOT: toolRoot, TMPDIR: temp, PGHOST: 'synthetic.invalid' };
  const runtime = resolveFixtureRuntime({ platform: 'linux', env });
  return { root, repo, toolRoot, launcher, temp, runtime, env, source };
}

function attempt(runtime, options, ready) {
  validateFixturePaths(runtime, options);
  return ready(runtime);
}

test('a relocated fixture keeps the exact Linux launcher, scratch and empty child environment', t => {
  const { runtime, toolRoot, repo, launcher, temp, env } = layout(t);
  const seen = [];
  assert.equal(attempt(runtime, { toolRoot, repo }, value => seen.push(value)), 1);
  assert.deepEqual(seen, [{ launcher, temp, env: {}, connectionArgs: [] }]);
  assert.deepEqual(env, { D1_TOOL_ROOT: toolRoot, TMPDIR: temp, PGHOST: 'synthetic.invalid' });
});

const launcherError = 'Fixture launcher must be the trusted run-isolated.cjs file.';
const scratchError = 'Fixture TMPDIR must be the private tool-root tmp directory outside the checkout.';
const rootError = 'Fixture D1_TOOL_ROOT must be a canonical, trusted directory.';
for (const [label, message, arrange] of [
  ['wrong executable in the trusted root', launcherError, ({ runtime, toolRoot, source }) => {
    runtime.launcher = path.join(toolRoot, 'other.cjs');
    fs.writeFileSync(runtime.launcher, source, { mode: 0o600 });
  }],
  ['right launcher name at an untrusted location', launcherError, ({ runtime, root, source }) => {
    runtime.launcher = path.join(root, 'run-isolated.cjs');
    fs.writeFileSync(runtime.launcher, source, { mode: 0o600 });
  }],
  ['scratch outside the tool root', scratchError, ({ runtime, root }) => {
    runtime.temp = path.join(root, 'other-tmp');
    fs.mkdirSync(runtime.temp, { mode: 0o700 });
  }],
  ['dot components in scratch', scratchError, ({ runtime, temp }) => {
    runtime.temp = `${temp}/../tmp`;
  }],
  ['launcher symlink', launcherError, ({ launcher }) => {
    fs.renameSync(launcher, `${launcher}.fake`);
    fs.symlinkSync(`${launcher}.fake`, launcher);
  }],
  ['scratch symlink', scratchError, ({ temp }) => {
    fs.renameSync(temp, `${temp}-real`);
    fs.symlinkSync(`${temp}-real`, temp);
  }],
  ['symlink in a tool-root ancestor', rootError, options => {
    const { root, toolRoot, runtime } = options;
    const alias = path.join(root, 'alias');
    fs.symlinkSync(root, alias);
    options.toolRoot = path.join(alias, path.basename(toolRoot));
    runtime.launcher = path.join(options.toolRoot, 'run-isolated.cjs');
    runtime.temp = path.join(options.toolRoot, 'tmp');
  }],
  ['directory instead of launcher', launcherError, ({ launcher }) => {
    fs.renameSync(launcher, `${launcher}.fake`);
    fs.mkdirSync(launcher, { mode: 0o700 });
  }],
  ['writable launcher', launcherError, ({ launcher }) => fs.chmodSync(launcher, 0o622)],
  ['shared scratch', scratchError, ({ temp }) => fs.chmodSync(temp, 0o755)],
  ['scratch inside checkout', scratchError, options => { options.repo = options.root; }],
]) {
  test(`rejects ${label} before calling the fixture`, t => {
    const options = layout(t);
    const { runtime, root } = options;
    arrange(options);
    const before = fs.readdirSync(root, { recursive: true }).sort();
    const seen = [];
    assert.throws(() => attempt(runtime, options, value => seen.push(value)), { name: 'Error', message });
    assert.deepEqual(seen, []);
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
  });
}
