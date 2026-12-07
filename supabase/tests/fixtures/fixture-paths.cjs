'use strict';

const fs = require('node:fs');
const path = require('node:path').posix;

const rootError = 'Fixture D1_TOOL_ROOT must be a canonical, trusted directory.';
const launcherError = 'Fixture launcher must be the trusted run-isolated.cjs file.';
const scratchError = 'Fixture TMPDIR must be the private tool-root tmp directory outside the checkout.';

function stat(entry, message) {
  try { return fs.lstatSync(entry); } catch { throw new Error(message); }
}

function validateFixturePaths({ launcher, temp }, { toolRoot, repo }) {
  // The operator selects a provisioned toolchain, not an arbitrary launcher path.
  if (typeof toolRoot !== 'string' || !path.isAbsolute(toolRoot) || toolRoot === '/' ||
      toolRoot.includes('\0') || path.resolve(toolRoot) !== toolRoot) throw new Error(rootError);
  const uid = process.getuid();
  const trustedOwner = s => s.uid === 0 || s.uid === uid;
  let dir = '/';
  for (const part of toolRoot.slice(1).split('/')) {
    dir = path.join(dir, part);
    const s = stat(dir, rootError);
    // Sticky system ancestors (e.g. /tmp) cannot replace a trusted user's child.
    const sharedAncestor = dir !== toolRoot && (s.mode & 0o1000) !== 0;
    if (!s.isDirectory() || !trustedOwner(s) || ((s.mode & 0o022) && !sharedAncestor)) {
      throw new Error(rootError);
    }
  }

  if (launcher !== path.join(toolRoot, 'run-isolated.cjs')) throw new Error(launcherError);
  const script = stat(launcher, launcherError);
  if (!script.isFile() || !trustedOwner(script) || (script.mode & 0o022)) throw new Error(launcherError);
  // Node reads the script; an executable mode bit is not required.
  try { fs.accessSync(launcher, fs.constants.R_OK); } catch { throw new Error(launcherError); }

  if (temp !== path.join(toolRoot, 'tmp')) throw new Error(scratchError);
  const checkout = fs.realpathSync(repo);
  if (temp === checkout || temp.startsWith(`${checkout}/`)) throw new Error(scratchError);
  const scratch = stat(temp, scratchError);
  if (!scratch.isDirectory() || scratch.uid !== uid || (scratch.mode & 0o777) !== 0o700) {
    throw new Error(scratchError);
  }
}

module.exports = { validateFixturePaths };
