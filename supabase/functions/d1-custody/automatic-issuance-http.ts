import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";

/** Trusted composition only; runTick closes over backend-owned state. */
export interface AutomaticIssuanceHttpConfiguration {
  readonly token: string;
  readonly runTick: () => Promise<unknown>;
}

const bodyLimit = 1024;
const emptyObject = /^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/;
const headers = { "content-type": "application/json", "cache-control": "no-store" };
const errors = {
  400: "invalid_request",
  401: "unauthorized",
  405: "method_not_allowed",
  413: "request_too_large",
  503: "issuance_tick_unavailable",
} as const;

function failure(status: keyof typeof errors): Response {
  return new Response(JSON.stringify({ error: errors[status] }), {
    status,
    headers: status === 405 ? { ...headers, allow: "POST" } : headers,
  });
}

/** Shared with the issuance configuration reader, not a credential source. */
export function issuanceTriggerTokenBytes(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  // Round trip rejects alternate encodings and nonzero padding bits.
  return bytes.length === 32 && bytes.toString("base64url") === value ? bytes : null;
}

async function bodyError(request: Request): Promise<400 | 413 | null> {
  const reader = request.body?.getReader();
  if (!reader) return 400;
  const bytes = new Uint8Array(bodyLimit);
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) return 400;
      if (chunk.value.byteLength > bodyLimit - length) {
        // Do not wait on an oversized stream's cancellation hooks.
        void reader.cancel().catch(() => {});
        return 413;
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes.subarray(0, length));
  // The exact empty-object JSON grammar permits no fields, duplicates or trailing JSON.
  return emptyObject.test(text) ? null : 400;
}

function capture(configuration: AutomaticIssuanceHttpConfiguration | undefined) {
  if (!configuration) return null;
  try {
    const token = issuanceTriggerTokenBytes(Object.getOwnPropertyDescriptor(configuration, "token")?.value);
    const runTick = Object.getOwnPropertyDescriptor(configuration, "runTick")?.value as unknown;
    if (!token || typeof runTick !== "function") return null;
    return { token, runTick: runTick as AutomaticIssuanceHttpConfiguration["runTick"] };
  } catch {
    return null;
  }
}

/** Route-agnostic; the host owns mounting and supplies an already-bound capability. */
export function createAutomaticIssuanceHttp(
  configuration?: AutomaticIssuanceHttpConfiguration,
): (request: Request) => Promise<Response> {
  const capability = capture(configuration);
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return failure(405);
    if (!capability) return failure(503);
    const { token, runTick } = capability;
    try {
      // Malformed and duplicate headers cannot decode to one canonical fixed-length token.
      const provided = issuanceTriggerTokenBytes(request.headers.get("x-d1-issuance-token"));
      if (!provided || !timingSafeEqual(provided, token)) return failure(401);
    } catch {
      return failure(503);
    }

    try {
      // Includes an empty query marker, which URL.search alone misses.
      if (request.url.includes("?") || request.url.includes("#")) return failure(400);
      const error = await bodyError(request);
      if (error) return failure(error);
    } catch {
      return failure(400);
    }

    try {
      await runTick();
      // A fixed acknowledgment is not a journal DTO or evidence of issuance.
      return new Response('{"ok":true}', { status: 200, headers });
    } catch {
      // The tick may already have advanced state; never retry here.
      return failure(503);
    }
  };
}
