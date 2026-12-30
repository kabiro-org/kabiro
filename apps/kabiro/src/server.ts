import { createKabiroApplication } from "./platform/server/application";
import { logFailure, reportFailure } from "./platform/server/failure-log";
import { startKabiroLifecycle } from "./platform/server/lifecycle";
import { startKabiroTransport, stopKabiroServers } from "./platform/server/transport";

const SERVER_DRAIN_TIMEOUT_MS = 15_000;

export type KabiroServerHandle = {
  servers: ReturnType<typeof startKabiroTransport>;
  close(): Promise<void>;
};

let rejectionHandlerRegistered = false;

export async function startKabiroServer(): Promise<KabiroServerHandle> {
  if (!rejectionHandlerRegistered) {
    rejectionHandlerRegistered = true;
    process.on(
      "unhandledRejection",
      reportFailure("Unhandled promise rejection", { component: "server" }),
    );
  }

  const application = await createKabiroApplication();
  const servers = startKabiroTransport(application);
  const closeBackgroundWork = startKabiroLifecycle(application);
  for (const server of servers) console.log(`Kabiro listening on ${server.url}`);

  let closing: Promise<void> | undefined;
  return {
    servers,
    close() {
      closing ??= (async () => {
        // Stop accepting new requests immediately, preserving a grace window for
        // in-flight HTTP requests. Close long-lived streams before that window.
        const httpDrain = stopKabiroServers(servers, SERVER_DRAIN_TIMEOUT_MS);
        await Promise.all([
          httpDrain,
          application.readInvalidationHub.close(),
          application.runtimeHub.closeAll(),
        ]);
        await closeBackgroundWork();
        await application.database.client.end();
      })();
      return closing;
    },
  };
}

if (import.meta.main) {
  const handle = await startKabiroServer();
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      void handle.close().then(
        () => process.exit(0),
        (cause) => {
          logFailure("Kabiro shutdown is incomplete", cause, { component: "server" });
          process.exit(1);
        },
      );
    });
}
