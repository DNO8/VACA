import { createRefundAutomaticHttp } from "../../functions/d1-custody/refund-automatic-http.ts";
import { createRefundAutomaticPage, type RefundAutomaticPage, type RefundAutomaticPageDependencies } from "../../functions/d1-custody/refund-automatic-page.ts";
import { automaticFixture, equal, token } from "./automatic-refund.ts";

export type AutomaticFixture = Awaited<ReturnType<typeof automaticFixture>>;
export const LANE = { REMAINDER: "verified_remainder_v2", FULL_GROSS: "full_gross_v1" } as const;
type Lane = (typeof LANE)[keyof typeof LANE];

interface PostedTransaction {
  readonly url: string;
  readonly xdr: string | null;
  readonly ackStatus: number;
}

// Count attempted POSTs separately from the eight genuine claim acquisition
// GETs. Delegate all decoding, signature/payment checks and ACKs to the fixture.
export async function automaticDispatchFixture(lane: Lane = LANE.REMAINDER) {
  const remainder = lane === LANE.REMAINDER;
  const f = await automaticFixture(false, remainder, !remainder);
  f.control.saveRemainderCandidate = remainder;
  f.control.executeRemainder = remainder;
  f.control.executeRefund = !remainder;
  const posts: PostedTransaction[] = [];
  let postAttempts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    if (!init || !("method" in init) || init.method !== "POST") return await f.fetcher(input, init);
    postAttempts++;
    const body = "body" in init ? init.body : undefined;
    if (typeof body !== "string") throw Error("expected form-encoded transaction");
    const reply = await f.fetcher(input, init);
    posts.push({ url: String(input), xdr: new URLSearchParams(body).get("tx"), ackStatus: reply.status });
    return reply;
  };
  return { f, dependencies: { ...f.pageDependencies, fetcher }, posts, postAttempts: () => postAttempts };
}

export function withNoRemainderAge(dependencies: RefundAutomaticPageDependencies) {
  return { ...dependencies, remainderMaximumAgeSeconds: null };
}

export function automaticTick(dependencies: RefundAutomaticPageDependencies) {
  // Capture one real page on the first authenticated use. Invalid factory
  // configuration is observable as the automatic HTTP boundary's exact 503.
  let page: RefundAutomaticPage | undefined;
  const maxBatchSize = dependencies.maxBatchSize;
  const handler = createRefundAutomaticHttp({ token, maxBatchSize, runPage(after) {
    page ??= createRefundAutomaticPage(dependencies);
    return page(after, maxBatchSize);
  } });
  return (credential = token) => handler(new Request("https://offline.invalid/functions/v1/d1-custody/internal-refund-tick", {
    method: "POST", headers: { "x-d1-refund-token": credential }, body: '{"afterRequestId":null}',
  }));
}

export async function assertResponse(response: Response, status: number, body: unknown) {
  equal(response.status, status);
  equal([...response.headers.entries()], [["cache-control", "no-store"], ["content-type", "application/json"]]);
  equal(await response.text(), JSON.stringify(body));
}
