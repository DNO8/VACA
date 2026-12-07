import type { AutomaticIssuanceConfiguration } from "./automatic-issuance-configuration.ts";
import { createAutomaticIssuanceHttp } from "./automatic-issuance-http.ts";
import { createAutomaticIssuanceObserver } from "./automatic-issuance-observer.ts";
import { createAutomaticIssuanceProcessor, type AutomaticIssuanceProcessorDependencies } from "./automatic-issuance-processor.ts";
import { createAutomaticIssuanceRetirement } from "./automatic-issuance-retirement.ts";
import { createAutomaticIssuanceTick } from "./automatic-issuance-tick.ts";
import { createAutomaticIssuanceWork } from "./automatic-issuance-work.ts";
import type { HorizonDiscoverySource } from "./discovery-source.ts";

export const AUTOMATIC_ISSUANCE_PATH = "/functions/v1/d1-custody/internal-issuance-tick";
type HostBindings = Omit<AutomaticIssuanceProcessorDependencies, "actor" | "source"> & {
  readonly source: HorizonDiscoverySource;
};

/** Private composition from the same validated bindings as the primary manual host. */
export function createDeploymentAutomaticIssuance(
  configuration: Readonly<AutomaticIssuanceConfiguration> | null,
  bindings: HostBindings,
) {
  try {
    const { namespace, pool, client, source, now } = bindings;
    if (configuration && configuration.namespace === namespace && configuration.pool === pool) {
      const scope = Object.freeze({ actor: configuration.actor, namespace, pool });
      const runTick = createAutomaticIssuanceTick({
        scan: createAutomaticIssuanceObserver(scope, { client, source }),
        work: createAutomaticIssuanceWork(scope, client),
        process: createAutomaticIssuanceProcessor({ ...bindings, ...scope }),
        // T16 loads before proof and refreshes its own request-bound anchored coverage.
        retire: request_id => createAutomaticIssuanceRetirement({ ...scope, request_id }, { client, source, now })(),
      });
      return createAutomaticIssuanceHttp({ token: configuration.token, runTick });
    }
  } catch { /* An unavailable issuance capability must not affect manual or refund routes. */ }
  return createAutomaticIssuanceHttp();
}
