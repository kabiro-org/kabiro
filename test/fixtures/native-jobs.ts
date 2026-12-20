import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase } from "#db/client";
import { runtimeConnectorTokens } from "#domain/runtime";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { createSubstrateControl } from "#runtime-kubernetes/substrate-control";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { createSubstrateLifecycle } from "../../apps/kabiro/src/coding/runtime/substrate";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { createSubstrateProvisioner } from "../../apps/kabiro/src/coding/runtime/substrate-provision";
import type { ProjectConfigurationReader } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import { writeFixtureCa } from "./integration-helpers";
import { nativeInstallationFixture, nativeProjectTemplate } from "./native-project";
import { createControlledSubstrateRpc } from "./substrate";

const DEFAULT_CONTRACT: SystemContract = {
  version: 1,
  primaryApp: "web",
  apps: [
    { id: "web", label: "Owned Web", command: ["node", "web.js"], port: 4321, healthPath: "/" },
  ],
};

export async function nativeJobsFixture(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  contract: SystemContract = DEFAULT_CONTRACT,
) {
  const [scope] = await database.client<
    { database: string; id: string; repository: string; actorTemplatePath: string }[]
  >`SELECT current_database() AS database,id,repository_url AS repository,actor_template_path AS "actorTemplatePath" FROM kabiro.project WHERE id=${projectID}`;
  if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.database))
    throw Error("Controlled native jobs require their owned database and Project");
  const forge = new URL(process.env["KABIRO_FORGEJO_PUBLIC_URL"] ?? "");
  if (forge.protocol !== "https:" || forge.port)
    throw Error("Controlled native jobs require their explicit Forge TLS origin");
  const declaration = systemContract.parse(contract);
  const directory = await mkdtemp(join(tmpdir(), "kabiro-native-jobs-"));
  const ca = await writeFixtureCa(directory);
  const base = nativeInstallationFixture();
  const conn = (tokenFile: string) => ({
    ...base.connection,
    bridge: "/unavailable-controlled-native-bridge",
    endpoint: "127.0.0.1:1",
    caFile: ca,
    tokenFile: join(directory, tokenFile),
  });
  const configuration: SubstrateInstallationConfiguration = {
    ...base,
    connection: conn("unavailable-editor-token"),
    provisioner: conn("unavailable-owner-token"),
    connectorURL: `wss://${forge.host}/internal/runtime-connect`,
    kabiroCAFile: ca,
    egressHosts: [forge.hostname],
  };
  const secret = kabiroSigningSecret();
  const hub = new RuntimeHub(async () => {});
  const projectReads: { repository: string; revision: string; actorTemplatePath: string }[] = [];
  const projectConfiguration = {
    systemContract: declaration,
    actorTemplate: { ...nativeProjectTemplate, path: scope.actorTemplatePath },
  };
  const readConfiguration: ProjectConfigurationReader = async (
    repository,
    revision,
    actorTemplatePath,
  ) => {
    if (
      repository !== scope.repository ||
      actorTemplatePath !== scope.actorTemplatePath ||
      !/^[a-f0-9]{40}$/.test(revision)
    )
      throw Error(
        "Controlled native Project reads require their exact repository, commit and path",
      );
    projectReads.push({ repository, revision, actorTemplatePath });
    return structuredClone(projectConfiguration);
  };
  const { resources, calls, call } = createControlledSubstrateRpc(database, configuration.runtime, {
    requireScopedAtespace: true,
  });
  const attempts = new Set<string>();
  const track = async (work: Promise<string>) => {
    const id = await work;
    attempts.add(id);
    return id;
  };
  const control = createSubstrateControl(call);
  const lifecycle = createSubstrateLifecycle({
    database,
    hub,
    secret,
    installation: configuration,
    editor: control,
    owner: control,
  });
  const provisioner = createSubstrateProvisioner({
    database,
    secret,
    installation: configuration,
    lifecycle,
    readConfiguration,
    readContract: async () => structuredClone(declaration),
  });
  return {
    calls,
    projectReads,
    resources,
    configuration,
    startVerification: (id: string, userID: string) =>
      track(provisioner.startVerification(projectID, id, userID)),
    startStaging: (
      userID: string,
      optionsOrPromo?: string | { revision?: string; replacement?: boolean },
      revision?: string,
    ) =>
      track(
        provisioner.startStaging(
          projectID,
          userID,
          typeof optionsOrPromo === "object"
            ? optionsOrPromo
            : revision !== undefined || optionsOrPromo !== undefined
              ? {
                  ...(revision !== undefined && { revision }),
                  ...(optionsOrPromo !== undefined && { replacement: true }),
                }
              : undefined,
        ),
      ),
    startPublication: (id: string, userID: string) =>
      track(provisioner.startPublication(projectID, id, userID)),
    stop: async (attemptID: string) => void (await lifecycle.stop(attemptID)),
    tokens: (attemptID: string, generation: number) =>
      runtimeConnectorTokens(secret, attemptID, generation),
    async close() {
      for (const id of attempts) hub.revoke(id);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
