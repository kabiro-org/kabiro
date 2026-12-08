import { configuredSubstrateInstallation } from "./coding/runtime/substrate-workspaces";
import { createKabiroApplication } from "./platform/server/application";
import { startKabiroLifecycle } from "./platform/server/lifecycle";
import { createStartupDispatchGate } from "./platform/server/startup-dispatch";
import { startKabiroTransport } from "./platform/server/transport";

const application = await createKabiroApplication();
const servers = startKabiroTransport(application);
const nativeInstallation = configuredSubstrateInstallation();
const closeBackgroundWork = startKabiroLifecycle(
  application,
  createStartupDispatchGate({
    required: Boolean(process.env["KABIRO_HELM_RELEASE"]),
    origin: application.kabiroOrigin,
    nativeBinding: nativeInstallation,
    startupID: application.startupID,
    caFile: nativeInstallation?.kabiroCAFile,
  }),
);
for (const server of servers) console.log(`Kabiro listening on ${server.url}`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      for (const server of servers) await server.stop(true);
      await closeBackgroundWork();
      await application.database.client.end();
    })().then(
      () => process.exit(0),
      (cause) => {
        console.error("Kabiro shutdown is incomplete", cause);
        process.exit(1);
      },
    );
  });
