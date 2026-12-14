import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase } from "#db/client";
import { runtimeConnectorTokens } from "#domain/runtime";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import type { ProjectConfigurationReader } from "../../apps/kabiro/src/coding/runtime/substrate-configuration";
import { createSubstrateIsolated } from "../../apps/kabiro/src/coding/runtime/substrate-isolated";
import { createSubstrateVerification } from "../../apps/kabiro/src/coding/runtime/substrate-verification";
import type { SubstrateWorkspaceConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { nativeInstallationFixture, nativeProjectTemplate } from "./native-project";
import { createControlledSubstrateRpc } from "./substrate";

type Database = ReturnType<typeof createDatabase>;

// Real Kabiro Verification/Staging owners and baseline constraints with an
// in-memory official-RPC peer. No native server, Actor, worker or model is used.
// The peer only answers operations dispatched by the existing product owners;
// this fixture never inserts an isolated Attempt or bypasses its owner trigger.
export async function nativeJobsFixture(
  database: Database,
  projectID: string,
  contract: SystemContract = {
    version: 1,
    primaryApp: "web",
    apps: [
      { id: "web", label: "Owned Web", command: ["node", "web.js"], port: 4321, healthPath: "/" },
    ],
  },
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
  const ca = join(directory, "fixture-ca.pem");
  await writeFile(
    ca,
    "-----BEGIN CERTIFICATE-----\nowned-controller-fixture\n-----END CERTIFICATE-----\n",
  );
  const base = nativeInstallationFixture();
  const configuration: SubstrateWorkspaceConfiguration = {
    ...base,
    deployment: "owned-test",
    database: scope.database,
    projectID,
    connection: {
      ...base.connection,
      bridge: "/unavailable-controlled-native-bridge",
      endpoint: "127.0.0.1:1",
      caFile: ca,
      tokenFile: join(directory, "unavailable-editor-token"),
    },
    provisioner: {
      ...base.provisioner,
      bridge: "/unavailable-controlled-native-bridge",
      endpoint: "127.0.0.1:1",
      caFile: ca,
      tokenFile: join(directory, "unavailable-owner-token"),
    },
    connectorURL: `wss://${forge.host}/internal/runtime-connect`,
    kabiroCAFile: ca,
    egressHosts: [forge.hostname],
  };
  const secret = kabiroSigningSecret();
  const hub = new RuntimeHub(async () => {});
  const projectReads: { repository: string; revision: string; actorTemplatePath: string }[] = [];
  // The controlled repository has these same saved files at each exact fixture
  // commit. Branches, another Project and the mutable checkout are not readers.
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
    async startVerification(id: string, userID: string) {
      const attemptID = await verification.start(id, userID);
      attempts.add(attemptID);
      return attemptID;
    },
    async startStaging(userID: string, promotionID?: string) {
      const attemptID = await isolated.stage(userID, promotionID);
      attempts.add(attemptID);
      return attemptID;
    },
    async startPublication(id: string, userID: string) {
      const attemptID = await isolated.publish(id, userID);
      attempts.add(attemptID);
      return attemptID;
    },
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
