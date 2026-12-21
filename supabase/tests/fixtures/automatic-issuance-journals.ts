import { deepStrictEqual as equal, ok } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { hash, Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { createAutomaticIssuanceRpc } from "../../functions/d1-custody/automatic-issuance-rpc.ts";
import { createAutomaticPreparation } from "../../functions/d1-custody/automatic-preparation.ts";
import { TestnetPayments } from "../../functions/d1-custody/adapters.ts";
import { createIssuanceCoordinator } from "../../functions/d1-custody/issuance-coordinator.ts";
import { fixture, request_id, type AutomaticFixtureTransport } from "./automatic-issuance-processor.ts";

type H = ReturnType<typeof fixture>;
type Row = Record<string, unknown>;
const automaticAttempt = "d1_load_automatic_submission_attempt", automaticSigned = "d1_load_automatic_signed_transaction";
const automaticObservation = "d1_load_automatic_financial_observation", freshObservation = "d1_record_fresh_automatic_financial_observation";
const automaticClaim = "d1_claim_automatic_submission_attempt", automaticSign = "d1_record_automatic_signed_transaction";
const sign = "d1_record_signed_transaction", claim = "d1_claim_submission_attempt";

export function automaticFixture(fault = "", reply: AutomaticFixtureTransport["reply"] = (_request, saved) =>
  Response.json({ hash: saved.transaction_hash, successful: true })) {
  let signed: Row | null = null, winner: Row | null = null, observation: Row | null = null, losingWinner: Row | null = null;
  const h = fixture(true, { signed: () => structuredClone(signed), reply });
  const { namespace, pool, actor, client } = h.dependencies;
  const rpc = client.rpc, identity = { namespace, pool, network: "TESTNET", request_id: h.request_id, revision: 1 };
  const now = h.dependencies.now();
  let clock = now;
  const response = (data: unknown) => ({ data: structuredClone(data), error: null });
  const lookup = (kind: string, row: Row) => response({ ...identity, kind: `d1_automatic_${kind}_lookup`, ...row });
  h.dependencies.now = () => clock;
  h.dependencies.loadPoolSigner = (address: string) => {
    h.events.push("key"); equal(address, pool);
    return Keypair.fromRawEd25519Seed(Buffer.alloc(32, 221)); // Same public synthetic seed as the captured fixture.
  };
  client.rpc = async (name, args) => {
    if (name === freshObservation) {
      const result = await rpc(name, args);
      observation = structuredClone(result.data.observation);
      return result;
    }
    if (name === automaticAttempt || name === automaticSigned || name === automaticObservation || name === automaticClaim || name === automaticSign) {
      h.events.push(name); h.calls.push([name, structuredClone(args)]);
      equal([args.p_request_id, args.p_actor], [h.request_id, actor]);
      if (name === automaticAttempt) return lookup("submission_attempt", { attempt: winner });
      if (name === automaticSigned) return lookup("signed_transaction", { transaction: signed });
      ok(observation);
      if (name === automaticObservation) {
        const receipt = fault === "lost to other actor" && winner && args.p_snapshot_hash === winner.snapshot_hash
          ? { ...observation, authorized_by: winner.authorized_by, snapshot_hash: winner.snapshot_hash,
            snapshot: { ...(observation.snapshot as Row), actor: winner.authorized_by } }
          : observation;
        equal(args.p_snapshot_hash, receipt.snapshot_hash);
        return lookup("financial_observation", { transaction_hash: receipt.transaction_hash,
          snapshot_hash: receipt.snapshot_hash, observation: receipt });
      }
      equal(args.p_snapshot_hash, observation.snapshot_hash);
      if (name === automaticSign) {
        const xdr = String(args.p_signed_xdr), tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
        ok(tx instanceof Transaction); equal(tx.signatures.length, 1);
        ok(Keypair.fromPublicKey(pool).verify(tx.hash(), tx.signatures[0].signature()));
        equal(tx.hash().toString("hex"), observation.transaction_hash);
        const snapshot = observation.snapshot as { unsigned: { reservation: Row } };
        equal(signed, null); h.mutations.push(name);
        signed = { ...identity, kind: "d1_automatic_signed_transaction_journal", authorized_by: actor, signed_xdr: xdr,
          envelope_hash: hash(Buffer.from(xdr, "base64")).toString("hex"), transaction_hash: observation.transaction_hash,
          snapshot_hash: observation.snapshot_hash, reservation: snapshot.unsigned.reservation };
        return response(signed);
      }
      if (fault === "denied" || h.modes.deny === name) return { data: null, error: { code: "42501", message: "unauthorized_issuance_service_scope" } };
      ok(signed); equal(winner, null); h.mutations.push(name);
      winner = { ...identity, kind: "d1_automatic_submission_attempt", authorized_by: actor, claimed_at: clock,
        attempt_id: args.p_attempt_id, snapshot_hash: signed.snapshot_hash, envelope_hash: signed.envelope_hash,
        transaction_hash: signed.transaction_hash, reservation: signed.reservation };
      if (fault === "lost to other actor") {
        // A concurrent authorized actor won with a separate observation of the same envelope.
        winner = { ...winner, authorized_by: h.dependencies.teamFunders[0], snapshot_hash: "8".repeat(64),
          attempt_id: request_id };
      }
      if (fault === "lost" || fault === "lost to other actor") throw Error("claim committed before connection closed");
      if (fault === "malformed") return response({ kind: "d1_automatic_submission_claim", revision: 1, claimed: true });
      const mismatched = { ...winner, attempt_id: request_id };
      if (fault === "historical") winner = losingWinner = mismatched;
      return response({ kind: "d1_automatic_submission_claim", revision: 1, claimed: !losingWinner,
        attempt: fault === "wrong nonce" ? mismatched : winner });
    }
    return await rpc(name, args);
  };
  return { ...h, expire() { clock = now + 31; }, winner: () => structuredClone(winner) };
}

export async function seedLegacyAttempt(h: H) {
  const { namespace, pool, actor, now, loadPoolSigner, client, fetcher } = h.dependencies;
  await createAutomaticPreparation({ namespace, pool, actor }, { client, payments: new TestnetPayments(fetcher) })(h.hint);
  const dispatcher = createAutomaticIssuanceRpc({ namespace, actor, pool, request_id: h.request_id }, client);
  const args = { p_request_id: h.request_id, p_authorized_by: actor };
  const rpc = async (name: string, params: Row = {}) => {
    const result = await dispatcher.rpc(name, { ...args, ...params }); equal(result.error, null); return result.data;
  };
  const { unsignedXdr, reservation } = await createIssuanceCoordinator({ pool, now, fee: () => "100",
    observeAccount: async () => ({ network: "TESTNET", pool, sequence: "2" }), database: {
      loadUnsignedTransaction: () => rpc("d1_load_unsigned_transaction"), registerIssuanceIntent: () => rpc("d1_register_issuance_intent"),
      reserveIssuanceSequence: (_id, _admin, sequence) => rpc("d1_reserve_issuance_sequence", { p_observed_account_sequence: sequence }),
      saveUnsignedTransaction: (_id, _admin, xdr, digest) => rpc("d1_save_unsigned_transaction", { p_unsigned_xdr: xdr, p_transaction_hash: digest }),
    } })(h.request_id, actor);
  const tx = TransactionBuilder.fromXDR(unsignedXdr, Networks.TESTNET); ok(tx instanceof Transaction);
  tx.sign(await loadPoolSigner(pool));
  const financial = await rpc("d1_record_fresh_initial_financial_observation", { p_snapshot: {
    kind: "d1_initial_financial_snapshot", revision: 1, namespace, pool, network: "TESTNET", requestId: h.request_id,
    commitment: { reservation }, expiresAt: now() + 30,
  } });
  const p_snapshot_hash = (financial as Row).snapshot_hash;
  await rpc(sign, { p_snapshot_hash, p_signed_xdr: tx.toXDR() });
  await rpc(claim, { p_snapshot_hash, p_attempt_id: crypto.randomUUID() });
}
