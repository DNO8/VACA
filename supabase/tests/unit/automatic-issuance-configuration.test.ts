import { StrKey } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readAutomaticIssuanceConfiguration } from "../../functions/d1-custody/automatic-issuance-configuration.ts";

// Encode synthetic public bytes only; no private key generation or signing.
const pool = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const actor = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const flag = "D1_AUTOMATIC_ISSUANCE_ENABLED";
const unavailable = { name: "Error", message: "automatic_issuance_configuration_unavailable" };
const settings = {
  [flag]: "true",
  D1_NAMESPACE: "5a08ccd6-b4ba-4b31-adc9-fe3e57a6bda7",
  D1_POOL_PUBLIC_KEY: pool,
  D1_ISSUANCE_SERVICE_ACTOR: actor,
  D1_ISSUANCE_TRIGGER_TOKEN: "A".repeat(43),
};
function read(overrides: Record<string, string | undefined> = {}, publicPool = pool) {
  const values: Record<string, string | undefined> = { ...settings, ...overrides };
  return readAutomaticIssuanceConfiguration(name => values[name], publicPool);
}

Deno.test("issuance disabled or invalid flag never reads any other setting", () => {
  for (const value of [undefined, "false", "", "True", "true\n"]) {
    const reads: string[] = [];
    const load = () => readAutomaticIssuanceConfiguration(name => {
      reads.push(name);
      assert.equal(name, flag);
      return value;
    }, "not even a public key");
    if (value === undefined || value === "false") assert.equal(load(), null);
    else assert.throws(load, unavailable);
    assert.deepEqual(reads, [flag]);
  }
});

Deno.test("enabled issuance captures a frozen actor and exact namespace/pool binding", () => {
  const values: Record<string, string | undefined> = { ...settings };
  const config = readAutomaticIssuanceConfiguration(name => values[name], pool);
  values.D1_NAMESPACE = "changed";
  values.D1_ISSUANCE_SERVICE_ACTOR = pool;
  values.D1_ISSUANCE_TRIGGER_TOKEN = "changed";
  assert.deepEqual(config, { actor, namespace: settings.D1_NAMESPACE, pool, token: settings.D1_ISSUANCE_TRIGGER_TOKEN });
  assert.ok(Object.isFrozen(config));
  assert.throws(() => read({}, actor), unavailable);
});

Deno.test("enabled issuance rejects missing/noncanonical values and pool identity", () => {
  const badChecksum = (address: string) => address.slice(0, -1) + (address.endsWith("A") ? "B" : "A");
  const cases: Record<string, (string | undefined)[]> = {
    D1_NAMESPACE: [undefined, settings.D1_NAMESPACE.toUpperCase(), settings.D1_NAMESPACE + "\n", "abc"],
    D1_POOL_PUBLIC_KEY: [undefined, pool.toLowerCase(), actor, badChecksum(pool)],
    D1_ISSUANCE_SERVICE_ACTOR: [undefined, pool, actor + "\n", actor.toLowerCase(), badChecksum(actor), "service_role"],
    D1_ISSUANCE_TRIGGER_TOKEN: [undefined, "A".repeat(42), "A".repeat(44), "A".repeat(42) + "B", "A".repeat(42) + "=", "A".repeat(43) + "\n"],
  };
  for (const [key, values] of Object.entries(cases)) {
    values.forEach((value, i) => assert.throws(() => read({ [key]: value }), unavailable, `${key}[${i}]`));
  }
  const invalidPool = "G" + "Z".repeat(55);
  assert.throws(() => read({ D1_POOL_PUBLIC_KEY: invalidPool }, invalidPool), unavailable);
});

Deno.test("known refund and platform credentials cannot become issuance authority", () => {
  assert.throws(() => read({ D1_REFUND_SERVICE_ACTOR: actor }), unavailable);
  for (const key of ["D1_REFUND_TICK_TOKEN", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY"]) {
    assert.throws(() => read({ [key]: settings.D1_ISSUANCE_TRIGGER_TOKEN }), unavailable, key);
  }
  assert.ok(read({ D1_REFUND_SERVICE_ACTOR: pool, D1_REFUND_TICK_TOKEN: "Q".repeat(43), SUPABASE_SERVICE_ROLE_KEY: "platform" }));
});

Deno.test("configuration lookup errors are closed and never preserve sensitive causes", () => {
  assert.throws(() => readAutomaticIssuanceConfiguration(name => {
    if (name === flag) return "true";
    throw new Error("private diagnostic");
  }, pool), (error: unknown) => error instanceof Error &&
    error.message === unavailable.message && error.cause === undefined);
});
