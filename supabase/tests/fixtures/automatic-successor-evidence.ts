import { strictEqual } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { StrKey } from "@stellar/stellar-sdk";
import type { CustodyDatabase } from "../../functions/d1-custody/adapters.ts";

type Reply = Awaited<ReturnType<ConstructorParameters<typeof CustodyDatabase>[0]["rpc"]>>;
export const key = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const hex = (byte: number) => byte.toString(16).padStart(64, "0");
const uuid = (byte: number) => `00000000-0000-4000-8000-${hex(byte).slice(-12)}`;
export const scope = { actor: key(1), namespace: uuid(1), pool: key(2), request_id: uuid(2) };
export const call = ["d1_load_automatic_successor_evidence", { p_actor: scope.actor, p_namespace: scope.namespace,
  p_pool: scope.pool, p_request_id: scope.request_id }];
export const token = (ledger: number, index = 1, op = 0) => String((BigInt(ledger) << 32n) + BigInt(index * 4096 + op));
export const ledger = (sequence: number, closedAt: number) => ({ sequence, closedAt, hash: hex(sequence) });
export const entry = (n = 0, paymentLedger = 20) => ({
  actor: key(3), request_id: uuid(1000 + n),
  payment: { operation_id: token(paymentLedger, n + 1, 1), transaction_hash: hex(1000 + n) },
  allocation: { asset: { type: "issued" as const, code: "USD1", issuer: key(4) },
    amount_stroops: "9223372036854775807", beneficiary: key(5), deadline: 1000 },
  issuance: { transaction_hash: hex(3000 + n), envelope_hash: hex(5000 + n), sequence: String(9007199254740993n + BigInt(n)),
    attempt_id: uuid(3000 + n), outcome_hash: hex(7000 + n), claimable_balance_id: `00000000${hex(9000 + n)}` },
  inclusion: ledger(22, 900),
  retirement: { ...ledger(23, 910), account_sequence: "9223372036854775807", last_modified_ledger: 22 },
  future_refund_fee_stroops: "9007199254740993",
});
export const dto = <T extends unknown[]>(...entries: T) => ({
  kind: "d1_automatic_successor_evidence", revision: 1, network: "TESTNET", ...scope, anchor: ledger(24, 920),
  history: { first_ledger: 19, cursor: token(22), page_count: 2, record_count: entries.length ? 8 : 1 },
  entry_count: entries.length, evidence_hash: hex(12), entries,
});
export function server(value: unknown = dto()) {
  const calls: unknown[] = [];
  let hooks = 0;
  const h = {
    calls, scope: { ...scope }, reply: (): unknown => ({ data: value, error: null }),
    snapshot: () => ({ calls: structuredClone(calls), hooks, writes: 0 }),
    trap: () => { hooks++; throw new Error("synthetic private hook"); },
    client: { async rpc(name: string, args: Record<string, unknown>): Promise<Reply> {
      strictEqual(this, h.client);
      calls.push([name, { ...args }]);
      return h.reply() as Reply;
    } },
  };
  return h;
}
