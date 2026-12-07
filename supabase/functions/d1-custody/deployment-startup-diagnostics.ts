// Entire log lines are constants. Never inspect or serialize a thrown value.
const messages = Object.freeze({
  manual_factory: "d1_manual_startup_failure stage=manual_factory category=construction",
  public_configuration: "d1_manual_startup_failure stage=public_configuration category=configuration",
  service_configuration: "d1_manual_startup_failure stage=service_configuration category=configuration",
  client_construction: "d1_manual_startup_failure stage=client_construction category=construction",
  sdk_client: "d1_manual_startup_failure stage=sdk_client category=construction",
  rpc_adapter: "d1_manual_startup_failure stage=rpc_adapter category=construction",
  host_construction: "d1_manual_startup_failure stage=host_construction category=construction",
  automatic_handler: "d1_manual_startup_failure stage=automatic_handler category=construction",
});
export type StartupStepRunner = <T>(stage: keyof typeof messages, build: () => T) => T;
export const runStartupStep: StartupStepRunner = (_stage, build) => build();

/** One context per manual factory: nested failures report only the first stage. */
export function createManualStartupDiagnostics(
  report: (line: string) => void = line => console.error(line),
): StartupStepRunner {
  let reported = false;
  return (stage, build) => {
    try { return build(); } catch (error) {
      if (!reported) {
        reported = true;
        const line = typeof stage === "string" && Object.hasOwn(messages, stage)
          ? messages[stage] : messages.manual_factory;
        try { report(line); } catch { /* Diagnostics must not replace the original failure. */ }
      }
      throw error;
    }
  };
}
