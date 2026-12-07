import { StrKey } from "@stellar/stellar-sdk";
import { issuanceTriggerTokenBytes } from "./automatic-issuance-http.ts";

/** Private server configuration; never log or serialize the token. */
export interface AutomaticIssuanceConfiguration {
  readonly actor: string;
  readonly namespace: string;
  readonly pool: string;
  readonly token: string;
}

const namespacePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const otherTokenSettings = [
  "D1_REFUND_TICK_TOKEN",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_PUBLISHABLE_KEY",
] as const;

function publicAddress(value: unknown): value is string {
  return typeof value === "string" && /^G[A-Z2-7]{55}$/.test(value) &&
    StrKey.isValidEd25519PublicKey(value);
}

/** Read once in trusted composition. This is not a database enrollment check. */
export function readAutomaticIssuanceConfiguration(
  getEnv: (name: string) => string | undefined,
  publicPool: string,
): Readonly<AutomaticIssuanceConfiguration> | null {
  try {
    const flag = getEnv("D1_AUTOMATIC_ISSUANCE_ENABLED");
    if (flag === undefined || flag === "false") return null;
    if (flag !== "true") throw new Error();

    const namespace = getEnv("D1_NAMESPACE");
    if (typeof namespace !== "string" || !namespacePattern.test(namespace) ||
      !publicAddress(publicPool) || getEnv("D1_POOL_PUBLIC_KEY") !== publicPool) throw new Error();
    const actor = getEnv("D1_ISSUANCE_SERVICE_ACTOR");
    if (!publicAddress(actor) || actor === publicPool || actor === getEnv("D1_REFUND_SERVICE_ACTOR")) {
      throw new Error();
    }
    const token = getEnv("D1_ISSUANCE_TRIGGER_TOKEN");
    if (typeof token !== "string" || !issuanceTriggerTokenBytes(token) ||
      otherTokenSettings.some(name => getEnv(name) === token)) throw new Error();

    return Object.freeze({ actor, namespace, pool: publicPool, token });
  } catch {
    // The injected reader and SDK may throw; never preserve their messages or causes.
    throw new Error("automatic_issuance_configuration_unavailable");
  }
}
