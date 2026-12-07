import { Buffer } from "node:buffer";
import { hash } from "@stellar/stellar-sdk";
import vectors from "../fixtures/donor-financial-jsonb-vectors.json" with { type: "json" };
import { validateDonorFinancialDigests as validate } from "../../functions/d1-custody/donor-financial-digest.ts";
import { CustodyError } from "../../functions/d1-custody/handler.ts";
import { issuanceCapture, type IssuanceFixture } from "../fixtures/donor-issuance.ts";
import { equal, requestId, donor, admin } from "../fixtures/donor-allocation.ts";

/** Dual-kind donor digest: the 072 automatic kind plus the SQL070-style kind fence.
 * The 028 legacy vectors and decisions are reused unchanged from the existing tests.
 *
 * The synthetic automatic rows below are NOT PostgreSQL serialization and NOT
 * financial evidence. Member text only reproduces jsonb::text ordering (length,
 * then bytes) and ": "/", " separators, so the digest must hash ORIGINAL captured
 * bytes instead of a re-serialization. Nested members are structural placeholders:
 * this unit validates the exact 21-key set, the identity bindings and the span
 * hash, never the automatic arithmetic (same digest-consistency-only boundary). */
interface AutomaticObservationInput {
  requestId: string; namespace: string; pool: string; actor: string; transactionHash: string;
}
type AutomaticRow = { request_id: string; snapshot_hash: string; receipt: string };
type AutomaticObservation = { row: AutomaticRow; snapshotText: string; snapshotHash: string };
const sha256 = (text: string) => hash(Buffer.from(text, "utf8")).toString("hex");
function byJsonbOrder(left: string, right: string) {
  const a = Buffer.from(left, "utf8"), b = Buffer.from(right, "utf8");
  return a.length - b.length || Buffer.compare(a, b);
}
function jsonbText(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(jsonbText).join(", ") + "]";
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort(byJsonbOrder)
    .map(key => JSON.stringify(key) + ": " + jsonbText(object[key])).join(", ") + "}";
}
/** The exact 21 keys of `d1_automatic_financial_snapshot`, revision 1 (072). */
function automaticSnapshot(input: AutomaticObservationInput): Record<string, unknown> {
  return {
    kind: "d1_automatic_financial_snapshot", revision: 1, namespace: input.namespace,
    network: "TESTNET", pool: input.pool, requestId: input.requestId, actor: input.actor,
    anchor: { sequence: 12, hash: "a".repeat(64), closedAt: 1761566400 },
    observedAt: 1761566401, expiresAt: 1761566425,
    preparation: { request_id: input.requestId },
    unsigned: { transactionHash: input.transactionHash },
    feeInventory: [],
    historyState: {}, creditState: {}, creation: {}, account: {},
    successorEvidence: { revision: 1, evidenceHash: "0".repeat(64), entryCount: 0 },
    principalByAsset: [{ asset: "native", grossStroops: "100000000", dischargedStroops: "0", netStroops: "100000000" }],
    fees: { approvedOperatingCreditStroops: "0", actualPoolFeesStroops: "0",
      unissuedRefundOperationIds: [], unissuedRefundHoldStroops: "0", priorRefundHolds: [],
      priorRefundHoldStroops: "0", currentIssuanceFeeStroops: "100", currentRefundHoldStroops: "200" },
    budget: {},
  };
}
function automaticObservation(
  input: AutomaticObservationInput, snapshot: Record<string, unknown> = automaticSnapshot(input)
): AutomaticObservation {
  const snapshotText = jsonbText(snapshot), snapshotHash = sha256(snapshotText);
  const receipt = { authorized_by: input.actor, kind: "d1_automatic_financial_observation",
    namespace: input.namespace, network: "TESTNET", pool: input.pool, request_id: input.requestId,
    revision: 1, snapshot, snapshot_hash: snapshotHash, transaction_hash: input.transactionHash };
  return { row: { request_id: input.requestId, snapshot_hash: snapshotHash, receipt: jsonbText(receipt) },
    snapshotText, snapshotHash };
}
/** Keep the captured member text verbatim, optionally adopting its own digest. */
function replaceSnapshotText(observation: AutomaticObservation, text: string, rehash = false): AutomaticObservation {
  const row: AutomaticRow = { ...observation.row };
  const receipt: Record<string, unknown> = JSON.parse(row.receipt);
  delete receipt.snapshot;
  if (rehash) row.snapshot_hash = receipt.snapshot_hash = sha256(text);
  row.receipt = jsonbText(receipt).slice(0, -1) + ', "snapshot": ' + text + "}";
  return { row, snapshotText: text, snapshotHash: row.snapshot_hash };
}

const legacyVector = vectors.vectors[0];
const digest = (text: string) => hash(Buffer.from(text, "utf8")).toString("hex");
const allocation = (f: IssuanceFixture, index = 0) => f.capture.allocations[index];
const transactionHash = (f: IssuanceFixture, index = 0) => JSON.parse(allocation(f, index).d1_unsigned_transactions!.receipt).transaction_hash;
function legacyRow(f: IssuanceFixture, vector = legacyVector, index = 0) {
  const id = allocation(f, index).donation_allocations.request_id;
  allocation(f, index).d1_initial_financial_observations.push({ request_id: id, snapshot_hash: vector.hash, receipt: vector.receiptText });
}
function automaticInput(f: IssuanceFixture, index = 0, actor = admin): AutomaticObservationInput {
  return { requestId: allocation(f, index).donation_allocations.request_id, namespace: f.capture.scope.namespace,
    pool: f.capture.scope.pool, actor, transactionHash: transactionHash(f, index) };
}
/** The automatic kind is captured per allocation beside, never inside, the legacy rows. */
function attachAutomatic(f: IssuanceFixture, index = 0, observation = automaticObservation(automaticInput(f, index))) {
  Object.assign(allocation(f, index), { d1_automatic_financial_observations: [observation.row] });
  return observation;
}
function automaticFixture(): { f: IssuanceFixture; observation: AutomaticObservation } {
  const f = issuanceCapture(3, false), observation = attachAutomatic(f);
  return { f, observation };
}
/** Envelope mutation keeps the captured snapshot span verbatim unless `change`
 * removed or replaced it, in which case the mutated envelope is serialized as is. */
function receiptChange(observation: AutomaticObservation, change: (receipt: Record<string, unknown>) => void) {
  const receipt: Record<string, unknown> = JSON.parse(observation.row.receipt), snapshot = receipt.snapshot;
  change(receipt);
  if (receipt.snapshot === snapshot) {
    delete receipt.snapshot;
    observation.row.receipt = jsonbText(receipt).slice(0, -1) + ', "snapshot": ' + observation.snapshotText + "}";
  } else observation.row.receipt = jsonbText(receipt);
}
function reject(f: IssuanceFixture) {
  const before = JSON.stringify(f); let error: unknown;
  try { validate(f.capture, f.command); } catch (e) { error = e; }
  if (!(error instanceof CustodyError)) throw Error("expected CustodyError");
  equal([error.status, error.code, error.message], [503, "donor_payment_unavailable", "donor_payment_unavailable"]);
  equal(JSON.stringify(f), before); // Includes every stored row and counter.
}
const frozen = (v: unknown): void => {
  if (v && typeof v === "object") { equal(Object.isFrozen(v), true); Object.values(v).forEach(frozen); }
};

Deno.test("automatic observation validates as the 21-key automatic kind with actor binding and original span hash", () => {
  const { f, observation } = automaticFixture(), before = JSON.stringify(f);
  const result = validate(f.capture, f.command), receipt = JSON.parse(observation.row.receipt);
  equal(result.financialAssurance, "digest-consistency-only");
  equal(result.financialDigests, [{ requestId: requestId(1), observations: [{ snapshotHash: observation.snapshotHash,
    snapshotText: observation.snapshotText, receipt }] }]);
  equal(Object.keys(receipt.snapshot).sort(), ["account", "actor", "anchor", "budget", "creation", "creditState",
    "expiresAt", "feeInventory", "fees", "historyState", "kind", "namespace", "network", "observedAt", "pool",
    "preparation", "principalByAsset", "requestId", "revision", "successorEvidence", "unsigned"]);
  equal([receipt.snapshot.kind, receipt.snapshot.revision], ["d1_automatic_financial_snapshot", 1]);
  equal(receipt.authorized_by, receipt.snapshot.actor);
  equal(digest(observation.snapshotText), observation.snapshotHash);
  equal(JSON.stringify(f), before); frozen(result);
  equal("issuance" in result || "state" in result.financialDigests[0], false);
});

const envelopeKeys = ["kind", "revision", "request_id", "namespace", "network", "pool", "authorized_by",
  "transaction_hash", "snapshot_hash", "snapshot"];
for (const key of envelopeKeys) Deno.test(`reject automatic observation ${key} substitution/missing member`, () => {
  for (const remove of [false, true]) {
    const { f, observation } = automaticFixture();
    const replacements: Record<string, unknown> = { revision: 2, request_id: requestId(9), namespace: requestId(9),
      pool: donor, network: "PUBLIC", transaction_hash: "f".repeat(64), snapshot_hash: "f".repeat(64), snapshot: null };
    receiptChange(observation, receipt => {
      if (remove) delete receipt[key]; else receipt[key] = replacements[key] ?? "d1_initial_financial_observation";
    });
    reject(f);
  }
});
Deno.test("reject automatic extra envelope keys and invalid authorizer checksums/types", () => {
  for (const value of ["G" + "A".repeat(55), "M" + "A".repeat(68), null, 1]) {
    const { f, observation } = automaticFixture(); receiptChange(observation, receipt => { receipt.authorized_by = value; }); reject(f);
  }
  const { f, observation } = automaticFixture(); receiptChange(observation, receipt => { receipt.extra = true; }); reject(f);
});
Deno.test("automatic actor is bound to authorized_by, unlike the legacy admin-only binding", () => {
  for (const [authorized, actor] of [[donor, admin], [admin, donor]]) {
    const f = issuanceCapture(3, false), input = automaticInput(f, 0, authorized as string);
    const snapshot = automaticSnapshot({ ...input, actor: actor as string });
    attachAutomatic(f, 0, automaticObservation(input, snapshot)); reject(f);
  }
});

for (const key of ["kind", "revision", "requestId", "namespace", "network", "pool", "actor"]) Deno.test(`reject hash-consistent automatic snapshot identity ${key}`, () => {
  const f = issuanceCapture(3, false), input = automaticInput(f);
  const snapshot = automaticSnapshot(input) as Record<string, unknown>;
  snapshot[key] = key === "revision" ? 2 : "wrong";
  attachAutomatic(f, 0, automaticObservation(input, snapshot));
  reject(f); // The digest was recomputed, so only the identity binding can reject.
});
Deno.test("require all and only the 21 automatic snapshot keys, never the legacy 19", () => {
  const { observation } = automaticFixture(), snapshot = JSON.parse(observation.snapshotText);
  equal(Object.keys(snapshot).length, 21);
  for (const key of Object.keys(snapshot)) {
    const f = issuanceCapture(3, false), input = automaticInput(f), altered = { ...snapshot };
    delete altered[key];
    attachAutomatic(f, 0, automaticObservation(input, altered));
    reject(f);
  }
  const extra = issuanceCapture(3, false), extraInput = automaticInput(extra);
  attachAutomatic(extra, 0, automaticObservation(extraInput, { ...snapshot, extra: true })); reject(extra);
  // A 028-shaped legacy snapshot under the automatic kind must not pass the fence.
  const legacyShaped = { ...JSON.parse(legacyVector.snapshotText), kind: "d1_automatic_financial_snapshot", actor: admin };
  equal(Object.keys(legacyShaped).length, 20);
  const crossed = issuanceCapture(3, false), crossedInput = automaticInput(crossed);
  attachAutomatic(crossed, 0, automaticObservation(crossedInput, legacyShaped)); reject(crossed);
});
Deno.test("automatic span hash binds original captured bytes and never re-serializes", () => {
  for (const text of [
    (o: AutomaticObservation) => o.snapshotText.replace('"revision": 1', '"revision": 1.00'),
    (o: AutomaticObservation) => o.snapshotText.replace("{", "{ "),
    (o: AutomaticObservation) => o.snapshotText.replace('"budget": {}', '"budget": {"x": 1}'),
  ].map(mutate => mutate(automaticObservation(automaticInput(issuanceCapture(3, false)))))) {
    const stale = issuanceCapture(3, false);
    attachAutomatic(stale, 0, replaceSnapshotText(automaticObservation(automaticInput(stale)), text));
    reject(stale); // Changed bytes cannot retain the ORIGINAL captured digest.
    const rehashed = issuanceCapture(3, false);
    attachAutomatic(rehashed, 0, replaceSnapshotText(automaticObservation(automaticInput(rehashed)), text, true));
    equal(validate(rehashed.capture, rehashed.command).financialDigests[0].observations[0].snapshotText, text);
  }
});
Deno.test("reject automatic duplicate hash, row/request mismatch and over-long span", () => {
  const { f, observation } = automaticFixture();
  Object.assign(allocation(f), { d1_automatic_financial_observations: [observation.row, { ...observation.row }] });
  reject(f);
  for (const key of ["request_id", "snapshot_hash"] as const) for (const value of ["wrong", key === "request_id" ? requestId(9) : "f".repeat(64)]) {
    const g = issuanceCapture(3, false), input = automaticInput(g);
    Object.assign(allocation(g), { d1_automatic_financial_observations: [{ ...automaticObservation(input).row, [key]: value }] });
    reject(g);
  }
  const h = issuanceCapture(3, false), input = automaticInput(h);
  const oversized = { ...automaticSnapshot(input), preparation: { request_id: input.requestId, padding: "x".repeat(1048577) } };
  attachAutomatic(h, 0, automaticObservation(input, oversized));
  reject(h); // 1 MiB UTF-8 ceiling.
});

Deno.test("kind fence: automatic receipt never passes the legacy observation path", () => {
  const f = issuanceCapture(3, false), observation = automaticObservation(automaticInput(f));
  legacyRow(f);
  allocation(f).d1_initial_financial_observations.push({ request_id: requestId(1),
    snapshot_hash: observation.snapshotHash, receipt: observation.row.receipt });
  reject(f);
});
Deno.test("kind fence: legacy receipt never passes the automatic observation path", () => {
  const f = issuanceCapture(3, false);
  Object.assign(allocation(f), { d1_automatic_financial_observations: [{ request_id: requestId(1),
    snapshot_hash: legacyVector.hash, receipt: legacyVector.receiptText }] });
  reject(f);
});
Deno.test("kind fence: mixed legacy and automatic kinds for one requestId fail closed", () => {
  const f = issuanceCapture(3, false);
  legacyRow(f); attachAutomatic(f);
  reject(f);
  const g = issuanceCapture(3, false, ["1.0000000", "1.0000000"]);
  legacyRow(g); attachAutomatic(g, 1); // Distinct requestIds may carry distinct kinds.
  equal(validate(g.capture, g.command).financialDigests.map(r => r.observations.length), [1, 1]);
  const h = issuanceCapture(3, false, ["1.0000000", "1.0000000"]);
  legacyRow(h); attachAutomatic(h, 0); attachAutomatic(h, 1);
  reject(h); // Any mixed allocation fails the whole capture, never only its own rows.
});

Deno.test("legacy positive control: legacy-only captures keep their existing decision", () => {
  const f = issuanceCapture(3, false);
  legacyRow(f);
  const before = JSON.stringify(f), result = validate(f.capture, f.command);
  equal(result.financialDigests, [{ requestId: requestId(1), observations: [{ snapshotHash: legacyVector.hash,
    snapshotText: legacyVector.snapshotText, receipt: JSON.parse(legacyVector.receiptText) }] }]);
  equal(JSON.stringify(f), before); frozen(result);
  const none = issuanceCapture(0, false);
  equal(validate(none.capture, none.command).financialDigests, [{ requestId: requestId(1), observations: [] }]);
});
Deno.test("an empty additive automatic member does not change the legacy decision", () => {
  const f = issuanceCapture(3, false); // An empty automatic member is not a mixed kind.
  Object.assign(allocation(f), { d1_automatic_financial_observations: [] });
  legacyRow(f);
  equal(validate(f.capture, f.command).financialDigests[0].observations.length, 1);
});
