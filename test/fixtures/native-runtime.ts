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
  const previousSecret = process.env["KABIRO_AUTH_SECRET"];
  let secretApplied = false;
  let f: Awaited<ReturnType<typeof substrateFixture>> | undefined;
  let localForge: ReturnType<typeof startLocalForgeGitServer> | undefined;

  const cleanup = async () => {
    if (f) {
      try {
        for (const row of await f.database.client<
          { id: string }[]
        >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`)
          f.hub.revoke(row.id);
      } catch {
        /* Best-effort cleanup if setup failed before project creation. */
      }
    }
    await localForge?.close().catch(() => {});
    await f?.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    if (secretApplied) {
      if (previousSecret === undefined) delete process.env["KABIRO_AUTH_SECRET"];
      else process.env["KABIRO_AUTH_SECRET"] = previousSecret;
      secretApplied = false;
    }
  };

  try {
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
                {
                  id: "api",
                  label: "API",
                  command: ["node", "api.js"],
                  port: 3001,
                  healthPath: "/",
                },
              ],
            }),
          }
        : {}),
    });
    f = await substrateFixture(revision, kind);
    const signingSecret = "owned-native-runtime-private-signing-secret-0123456789";
    process.env["KABIRO_AUTH_SECRET"] = signingSecret;
    secretApplied = true;
    const ca = join(directory, "ca.pem");
    await writeFile(
      ca,
      "-----BEGIN CERTIFICATE-----\nowned-controller-ca\n-----END CERTIFICATE-----\n",
    );
    localForge = startLocalForgeGitServer(repository);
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
    const owned = f;
    const forge = localForge;
    return {
      ...owned,
      configuration,
      revision,
      resources,
      calls,
      repository,
      connectorTokens: (attemptID: string, generation = 1) =>
        runtimeConnectorTokens(signingSecret, attemptID, generation),
      controller: (selected = configuration) =>
        createRuntimeController(owned.database, owned.hub, signingSecret, {
          configuration: selected,
          call,
          provisionerCall: call,
          forge: forge.forge,
          forgeConfig: forge.forgeConfig,
        }),
      loseNext(method: string) {
        lose = method;
      },
      beforeCall(callback: (method: string) => Promise<void>) {
        before = callback;
      },
      dispose: cleanup,
    };
  } catch (cause) {
    await cleanup();
    throw cause;
  }
}
