import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { Buffer } from "node:buffer";
import { deepStrictEqual as equal } from "node:assert/strict";
import { HorizonDiscoverySource } from "../../functions/d1-custody/discovery-source.ts";

const key = (byte: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, byte)).publicKey();
export const scope = { actor: key(31), namespace: "00000000-0000-4000-8000-000000000018", pool: key(32) };
export const binding = { p_actor: scope.actor, p_namespace: scope.namespace, p_pool: scope.pool };
export const initial = { kind: "d1_issuance_observer_state", revision: 1, ...scope, first_ledger: 9,
  version: "0", checkpoint: null, cursor: "0", coverage_complete: false };
export const ledger_hash = "a".repeat(64), memo_hash = "b".repeat(64), closed_at = 1009;
export const cursor = (ledger: number, index: number) => String((BigInt(ledger) << 32n) + BigInt(4096 + index));
export const date = (s: number) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
export const empty = (from = "0") => ({ revision: 1, from_cursor: from, to_cursor: from,
  through_ledger: 9, ledger_hash, closed_at, complete: true, records: [] });
export const receipt = (page = empty(), version = "1") => ({ ...initial, version, cursor: page.to_cursor,
  coverage_complete: page.complete, checkpoint: { cursor: page.to_cursor, through_ledger: page.through_ledger,
    ledger_hash: page.ledger_hash, closed_at: page.closed_at } });

export function horizon() {
  const donor = key(33), { pool } = scope;
  const pay = (from = donor, to = pool) => ({ sdk: Operation.payment({ source: from, destination: to, asset: Asset.native(), amount: "1" }),
    dto: { type: "payment", type_i: 1, from, to, amount: "1.0000000", asset_type: "native", source_account: from } });
  type Op = { sdk: ReturnType<typeof Operation.payment>; dto: Record<string, unknown> };
  const batch = (ledger: number, at: number, memo: Memo, ops: Op[], offset = 0) => {
    const builder = new TransactionBuilder(new Account(donor, String(ledger)), { fee: "100", networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime: 1030 }, memo });
    for (const op of ops) builder.addOperation(op.sdk);
    const tx = builder.build(), hash = tx.hash().toString("hex"), created_at = date(at);
    return { tx: { hash, paging_token: cursor(ledger, offset), ledger, created_at, successful: true,
      operation_count: ops.length, envelope_xdr: tx.toXDR() }, operations: ops.map(({ dto }, i) => ({ ...dto,
        id: cursor(ledger, offset + i + 1), paging_token: cursor(ledger, offset + i + 1),
        transaction_hash: hash, created_at, transaction_successful: true })) };
  };
  const hashMemo = Memo.hash(memo_hash), before = batch(8, 1008, hashMemo, [pay()]);
  const head = batch(9, closed_at, hashMemo, [pay(), pay(pool, donor), pay(donor, key(34)),
    { sdk: Operation.createAccount({ destination: pool, startingBalance: "1" }),
      dto: { type: "create_account", type_i: 0, account: pool, funder: donor, source_account: donor, starting_balance: "1.0000000" } }]);
  const nonHash = batch(9, closed_at, Memo.text("D1OPS"), [pay()], 4096), from = nonHash.operations[0].id;
  const operations = [...before.operations, ...head.operations, ...nonHash.operations];
  const list = (records: unknown[]) => ({ _embedded: { records }, _links: { next: { href: "https://no-fetch.invalid/" } } });
  const ops = (from: string) => `/accounts/${pool}/operations?order=asc&limit=50&include_failed=false&cursor=${from}`;
  const latest = ["/ledgers?limit=1&order=desc", list([{ sequence: 9, hash: ledger_hash, closed_at: date(closed_at) }])];
  const root = ["/", { network_passphrase: Networks.TESTNET, history_elder_ledger: 8, history_latest_ledger: 9 }];
  const queue = [latest, root, [ops("0"), list(operations)], [`/transactions/${before.tx.hash}`, before.tx],
    [`/transactions/${head.tx.hash}`, head.tx], [`/transactions/${nonHash.tx.hash}`, nonHash.tx], latest, root, [ops(from), list([])]];
  const source = new HorizonDiscoverySource(async (url, init) => {
    const next = queue.shift(), options = init as RequestInit | undefined;
    equal([String(url), options?.method, options?.redirect, options?.credentials, options?.signal instanceof AbortSignal],
      [`https://horizon-testnet.stellar.org${next?.[0]}`, "GET", "error", "omit", true]);
    return Response.json(next?.[1]);
  });
  const projected = operations.map((op, i) => ({
    type: ["incoming_payment", "incoming_payment", "outgoing_payment", "quarantined", "account_created", "incoming_payment"][i], paging_token: op.id,
    operation_id: op.id, ledger: i ? 9 : 8, transaction_hash: op.transaction_hash,
    confirmed_at: i ? closed_at : 1008, memo_hash: i < 2 ? memo_hash : null,
  }));
  return { source, queue, projected, from };
}
