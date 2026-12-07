const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");
const { test } = require("node:test");

const root = resolve(__dirname, "../..");
function checkBoundary(paths, expectedStatus, expectedOutput) {
  const scratch = mkdtempSync(join(tmpdir(), "vaca-publication-"));
  const env = { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const ignores = [".gitignore", "supabase/.gitignore"];
  try {
    mkdirSync(join(scratch, "supabase"));
    const before = ignores.map(name => readFileSync(join(root, name)));
    ignores.forEach((name, i) => writeFileSync(join(scratch, name), before[i]));
    const init = spawnSync("git", ["init", "-q", "--template=", scratch], { env, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    assert.equal(init.stdout, "");
    assert.equal(init.stderr, "");
    const result = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], {
      cwd: scratch, env, input: paths.join("\n") + "\n", encoding: "utf8",
    });
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.equal(result.stdout, expectedOutput);
    assert.equal(result.stderr, "");
    ignores.forEach((name, i) => assert.deepEqual(readFileSync(join(scratch, name)), before[i]));
    assert.equal(existsSync(join(scratch, ".git/index")), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("publish backend source, portable entrypoints and their fixture/document dependencies", () => {
  checkBoundary([
    "supabase/functions/d1-custody/deployment-index.ts",
    "supabase/migrations/077_d1_remainder_no_age_evidence.sql",
    "supabase/tests/publication-boundary.test.cjs",
    "supabase/tests/fixture-paths.test.cjs",
    "supabase/tests/retained-schema-loader.test.cjs",
    "supabase/tests/fixtures/fixture-paths.cjs",
    "supabase/tests/fixtures/retained-schema-loader.cjs",
    "supabase/tests/fixtures/automatic-refund.ts",
    "supabase/tests/fixtures/donor-read-r1-vectors.json",
    "supabase/docs/d1-automatic-financial-contract.md",
    "supabase/docs/d1-refund-automatic-page.md",
    "supabase/docs/d1-remainder-no-age-sql.md",
  ], 1, "");
});

test("local captures and private material remain excluded without staging effects", () => {
  const paths = [
    ".tooling/remainder-no-age-financial/result.json",
    ".tooling/flutter/bin/flutter",
    ".env", "cloudflare/issuance-trigger/.env.local",
    "supabase/functions/d1-custody/.env", "supabase/node_modules/package/index.js",
    "private.pem", "private.key", "private.p12", "private.pfx", "auth.json",
    "secrets/value.txt", ".ssh/config", "vaca_app/android/key.properties",
    "vaca_app/android/release.keystore", "vaca_app/android/release.jks",
    "supabase/docs/d1-refund-automatic-runtime-verification.md",
  ];
  checkBoundary(paths, 0, paths.join("\n") + "\n");
});
