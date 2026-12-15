import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { configuredSubstrateInstallation } from "../../coding/runtime/substrate-workspaces";
import { readServerConfig } from "./config";
import { createReadInvalidationHub } from "./invalidation-hub";
import { createWiringRefs, wirePlatform, wireRuntime } from "./wiring-runtime";
import { wireProductAndServices } from "./wiring-services";

export async function createKabiroApplication() {
  const config = readServerConfig();
  const nativeSetup = configuredSubstrateInstallation();
  if (!nativeSetup) throw new Error("Kabiro requires its Substrate installation configuration");

  const database = createDatabase();
  const readInvalidationHub = createReadInvalidationHub(database);
  const runtimeSecret = kabiroSigningSecret();
  const refs = createWiringRefs();

  const platform = await wirePlatform({ config, database, runtimeSecret, refs });
  const runtime = await wireRuntime({
    config,
    database,
    runtimeSecret,
    nativeSetup,
    platform,
    refs,
  });
  const services = await wireProductAndServices({
    config,
    database,
    runtimeSecret,
    platform,
    runtime,
    refs,
  });

  return {
    ...platform,
    ...runtime,
    ...services,
    database,
    readInvalidationHub,
    readInvalidationRoutes: readInvalidationHub.handleRoute,
    kabiroHost: config.kabiroHost,
    kabiroPort: config.kabiroPort,
    kabiroOrigin: config.kabiroOrigin,
    startupID: config.startupID,
    forgeConfig: {
      apiURL: config.forge.apiURL,
      token: config.forge.token,
      owner: config.forge.owner,
      publicURL: config.forge.publicOrigin,
    },
    ...(config.helmRelease ? { helmRelease: config.helmRelease } : {}),
  };
}
export type KabiroApplication = Awaited<ReturnType<typeof createKabiroApplication>>;
