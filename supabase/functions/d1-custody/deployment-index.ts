import "./deployment-global-compat.ts";
import { createClient } from "@supabase/supabase-js";
import { createDeploymentRuntime, createVideoAutoRuntime } from "./deployment-runtime.ts";
import { createDeploymentRpcClient } from "./deployment-rpc-client.ts";
import { createIndependentCustodyRouter } from "./deployment-routing.ts";

import { createManualStartupDiagnostics } from "./deployment-startup-diagnostics.ts";

const createSdkClient = (url: string, key: string) => createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
const dependencies = { getEnv: (name: string) => Deno.env.get(name),
  clientFactory: (url: string, key: string) => createDeploymentRpcClient(createSdkClient(url, key)),
  fetcher: globalThis.fetch.bind(globalThis), now: () => Math.floor(Date.now() / 1000) };
Deno.serve(createIndependentCustodyRouter(() => {
  const run = createManualStartupDiagnostics();
  return run("manual_factory", () => createDeploymentRuntime({ ...dependencies,
    clientFactory: (url, key) => {
      const client = run("sdk_client", () => createSdkClient(url, key));
      return run("rpc_adapter", () => createDeploymentRpcClient(client));
    },
  }, run));
}, () => createVideoAutoRuntime(dependencies)));
