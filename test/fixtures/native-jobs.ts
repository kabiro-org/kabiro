import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase } from "#db/client";
import { runtimeConnectorTokens } from "#domain/runtime";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import type { ProjectConfigurationReader } from "../../apps/kabiro/src/coding/runtime/substrate-configuration";
import {
  createSubstrateIsolated,
  createSubstrateVerification,
} from "../../apps/kabiro/src/coding/runtime/substrate-isolated";
import type { SubstrateWorkspaceConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { writeFixtureCa } from "./integration-helpers";
import { nativeInstallationFixture, nativeProjectTemplate } from "./native-project";
import { createControlledSubstrateRpc } from "./substrate";

type Database = ReturnType<typeof createDatabase>;

const DEFAULT_CONTRACT: SystemContract = {
  version: 1,
  primaryApp: "web",
  apps: [
    { id: "web", label: "Owned Web", command: ["node", "web.js"], port: 4321, healthPath: "/" },
  ],
};

// Real Kabiro Verification/Staging owners and baseline constraints with an in-memory official-RPC peer.
export async function nativeJobsFixture(
  database: Database,
  projectID: string,
  contract: SystemContract = DEFAULT_CONTRACT,
) {
  const [scope] = await database.client<
    { database: string; id: string; repository: string; actorTemplatePath: string }[]
  >`
    SELECT current_database() AS database,id,repository_url AS repository,
      actor_template_path AS "actorTemplatePath" FROM kabiro.project WHERE id=${projectID}`;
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
  const configuration: SubstrateWorkspaceConfiguration = {
    ...base,
    deployment: "owned-test",
    database: scope.database,
    projectID,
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
    const attemptID = await work;
    attempts.add(attemptID);
    return attemptID;
  };
  const verification = createSubstrateVerification(
    database,
    hub,
    secret,
    configuration,
    call,
    call,
    undefined,
    readConfiguration,
  );
  const isolated = createSubstrateIsolated(
    database,
    hub,
    secret,
    configuration,
    async () => structuredClone(declaration),
    call,
    call,
    undefined,
    readConfiguration,
  );
  return {
    calls,
    projectReads,
    resources,
    configuration,
    startVerification: (id: string, userID: string) => track(verification.start(id, userID)),
    startStaging: (userID: string, promotionID?: string) =>
      track(isolated.stage(userID, promotionID)),
    startPublication: (id: string, userID: string) => track(isolated.publish(id, userID)),
    async stop(attemptID: string) {
      const execution =
        (await verification.forAttempt(attemptID)) ?? (await isolated.forAttempt(attemptID));
      if (!execution) throw Error("Controlled native jobs cannot stop another runtime owner");
      await execution.stop();
    },
    tokens: (attemptID: string, generation: number) =>
      runtimeConnectorTokens(secret, attemptID, generation),
    async close() {
      for (const id of attempts) hub.revoke(id);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
