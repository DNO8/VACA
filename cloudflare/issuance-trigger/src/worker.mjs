// Public primary origin pinned by d1-custody deployment-runtime.ts (DEPLOYED_SCOPE).
// Compare the raw binding, not a normalized URL that can hide unsafe spelling.
const target = 'https://tgqxxnldwiqisopiclmk.supabase.co/functions/v1/d1-custody/internal-issuance-tick';
const turnTimeoutMs = 25000;
const ackBytes = new TextEncoder().encode('{"ok":true}');
const json = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const compactJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
// The last sextet of canonical unpadded base64url for 32 bytes has zero low bits.
const issuanceToken = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function cancel(stream) {
  // Neither network teardown nor an uncooperative stream may extend the turn.
  if (stream) void stream.cancel().catch(() => {});
}

async function acknowledged(response, signal) {
  const body = response.body;
  if (signal.aborted || response.status !== 200 || response.redirected || !body ||
      !json.test(response.headers.get('content-type') ?? '')) {
    cancel(body);
    return false;
  }
  const reader = body.getReader();
  const abortRead = () => cancel(reader);
  signal.addEventListener('abort', abortRead, { once: true });
  let offset = 0, eof = false;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        eof = true;
        return !signal.aborted && offset === ackBytes.length;
      }
      if (!value.byteLength || value.byteLength > ackBytes.length - offset) return false;
      for (const byte of value) if (byte !== ackBytes[offset++]) return false;
    }
    return false;
  } finally {
    signal.removeEventListener('abort', abortRead);
    if (!eof && !signal.aborted) cancel(reader);
    reader.releaseLock();
  }
}

export function createIssuanceWorker({
  fetcher = globalThis.fetch.bind(globalThis),
  log = console.log.bind(console),
  setTimer = globalThis.setTimeout.bind(globalThis),
  clearTimer = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  function configuration(env) {
    if (env?.ENABLED !== 'true') return 'disabled';
    if (env.ISSUANCE_TARGET_URL !== target) return 'invalid_configuration';
    const jwt = env.ISSUANCE_GATEWAY_JWT;
    const token = env.ISSUANCE_TOKEN;
    if (typeof jwt !== 'string' || jwt.length > 8192 || !compactJwt.test(jwt) ||
        typeof token !== 'string' || !issuanceToken.test(token)) return 'invalid_configuration';
    return { jwt, token };
  }

  async function turn({ jwt, token }, signal) {
    try {
      const response = await fetcher(target, {
        method: 'POST', redirect: 'manual', body: '{}', signal,
        headers: { Authorization: `Bearer ${jwt}`, 'x-d1-issuance-token': token,
          'Content-Type': 'application/json' },
      });
      return await acknowledged(response, signal) ? 'acknowledged' : 'unacknowledged';
    } catch {
      return 'transport_error';
    }
  }

  function configure(env) {
    try { return configuration(env); } catch { return 'invalid_configuration'; }
  }

  async function scheduled(_event, env) {
    const configured = configure(env);
    if (typeof configured === 'string') {
      log(`issuance_tick ${configured}`);
      return;
    }
    const controller = new AbortController();
    let expire, timer;
    const deadline = new Promise(resolve => { expire = resolve; });
    let phase;
    try {
      timer = setTimer(() => {
        expire('timeout');
        controller.abort();
      }, turnTimeoutMs);
      phase = await Promise.race([deadline, turn(configured, controller.signal)]);
    } catch {
      phase = 'transport_error';
    } finally {
      if (timer !== undefined) clearTimer(timer);
    }
    log(`issuance_tick ${phase}`);
  }

  return {
    scheduled,
    fetch() { return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } }); },
  };
}

export default createIssuanceWorker();
