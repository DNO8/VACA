const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Pin the current main fixture bytes, not the excluded historical snapshot.
const retained = [
  ['014', 'd82b95a44d4606f6cd7aa357316b20b32b125582d802c15fb0d5b808958b4a55'],
  ['20261011060218', '9f1e9e9f6ffff6f63091a3290516ba1c14658373abb43736a15d7e337db5d83a'],
];

function applyRetainedSchema(apply, fixtureDir = __dirname) {
  // Read and validate both files before applying either. Never follow a fixture symlink.
  const ready = retained.map(([version, digest]) => {
    const name = `retained-${version}.sql`;
    const file = path.join(fixtureDir, name);
    if (!fs.lstatSync(file).isFile()) {
      throw new Error(`Retained schema fixture is not a regular file: ${name}`);
    }
    const bytes = fs.readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error(`Retained schema fixture digest mismatch: ${name}`);
    }
    return [`${version}.sql`, bytes];
  });
  for (const [name, bytes] of ready) apply(name, bytes);
}

module.exports = { applyRetainedSchema };
