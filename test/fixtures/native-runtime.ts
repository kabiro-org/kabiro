import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeConnectorTokens } from "#domain/runtime";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { startLocalForgeGitServer } from "./file-git";
import { initGitRepo } from "./integration-helpers";
import { nativeProjectTemplate } from "./native-project";
import {
  createControlledSubstrateRpc,
  substrateFixture,
  substrateInstallConfig,
} from "./substrate";

// Actual Kabiro owners/PostgreSQL with controlled official RPC responses.
// This creates no Substrate resource and is not native runtime acceptance.
export async function nativeRuntimeFixture(
  kind: "personal" | "ticket" = "personal",
  contract = true,
) {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-native-runtime-"));
  const repository = join(directory, "repository");
  const revision = await initGitRepo(repository, {
    README: "Owned native Runtime fixture\n",
    [nativeProjectTemplate.path]: nativeProjectTemplate.content,
    ...(contract
      ? {
          ".kabiro/system.json": JSON.stringify({
            version: 1,
            primaryApp: "web",
            apps: [
              {
                id: "web",
                label: "Website",
                command: ["node", "web.js"],
                port: 4321,
                healthPath: "/",
              },
              {
                id: "editor",
                label: "Editor",
                command: ["node", "editor.js"],
                port: 3002,
                healthPath: "/",
              },
              { id: "api", label: "API", command: ["node", "api.js"], port: 3001, healthPath: "/" },
            ],
          }),
        }
      : {}),
  });
  const f = await substrateFixture(revision, kind);
  const previousSecret = process.env["KABIRO_AUTH_SECRET"];
  const signingSecret = "owned-native-runtime-private-signing-secret-0123456789";
  process.env["KABIRO_AUTH_SECRET"] = signingSecret;
  const ca = join(directory, "ca.pem");
  await writeFile(
    ca,
    "-----BEGIN CERTIFICATE-----\nowned-controller-ca\n-----END CERTIFICATE-----\n",
  );
  const localForge = startLocalForgeGitServer(repository);
  await f.database
    .client`UPDATE kabiro.project SET repository_url=${localForge.repositoryURL} WHERE id=${f.projectID}`;
  const configuration = {
    ...substrateInstallConfig(f, ca, "owned-test"),
    provisioner: { ...f.config.connection, tokenFile: "/owned/native-owner" },
  };
  let lose: string | undefined;
  let before: ((method: string) => Promise<void>) | undefined;
  const { resources, calls, call } = createControlledSubstrateRpc(f.database, f.config.runtime, {
    allowOverwrite: true,
    beforeCall: async (method) => {
      await before?.(method);
    },
    shouldLose: (method) => {
      if (lose !== method) return undefined;
      lose = undefined;
      return "Owned lost native reply";
    },
  });
  return {
    ...f,
    configuration,
    revision,
    resources,
    calls,
    repository,
    connectorTokens: (attemptID: string, generation = 1) =>
      runtimeConnectorTokens(signingSecret, attemptID, generation),
    controller: (selected = configuration) =>
      createRuntimeController(f.database, f.hub, signingSecret, {
        configuration: selected,
        call,
        provisionerCall: call,
        forge: localForge.forge,
        forgeConfig: localForge.forgeConfig,
      }),
    loseNext(method: string) {
      lose = method;
    },
    beforeCall(callback: (method: string) => Promise<void>) {
      before = callback;
    },
    async dispose() {
      for (const row of await f.database.client<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`)
        f.hub.revoke(row.id);
      await localForge.close();
      await f.dispose();
      await rm(directory, { recursive: true, force: true });
      if (previousSecret === undefined) delete process.env["KABIRO_AUTH_SECRET"];
      else process.env["KABIRO_AUTH_SECRET"] = previousSecret;
    },
  };
}
