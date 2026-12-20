import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeConnectorTokens } from "#domain/runtime";
import { createSubstrateControl } from "#runtime-kubernetes/substrate-control";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { startLocalForgeGitServer } from "./file-git";
import { applyEnv, initGitRepo, writeFixtureCa } from "./integration-helpers";
import { nativeProjectTemplate } from "./native-project";
import {
  createControlledSubstrateRpc,
  substrateFixture,
  substrateInstallConfig,
} from "./substrate";

const SYSTEM_CONTRACT = JSON.stringify({
  version: 1,
  primaryApp: "web",
  apps: [
    ["web", "Website", "web.js", 4321],
    ["editor", "Editor", "editor.js", 3002],
    ["api", "API", "api.js", 3001],
  ].map(([id, label, script, port]) => ({
    id,
    label,
    command: ["node", script],
    port,
    healthPath: "/",
  })),
});

export async function nativeRuntimeFixture(
  kind: "personal" | "ticket" = "personal",
  contract = true,
) {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-native-runtime-"));
  let restoreSecret: (() => void) | undefined;
  let f: Awaited<ReturnType<typeof substrateFixture>> | undefined;
  let localForge: ReturnType<typeof startLocalForgeGitServer> | undefined;

  const cleanup = async () => {
    if (f) {
      for (const row of await f.database.client<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`.catch(() => []))
        f.hub.revoke(row.id);
    }
    await localForge?.close().catch(() => {});
    await f?.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    restoreSecret?.();
    restoreSecret = undefined;
  };

  try {
    const repository = join(directory, "repository");
    const revision = await initGitRepo(repository, {
      README: "Owned native Runtime fixture\n",
      [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      ...(contract && { ".kabiro/system.json": SYSTEM_CONTRACT }),
    });
    f = await substrateFixture(revision, kind);
    const signingSecret = "owned-native-runtime-private-signing-secret-0123456789";
    restoreSecret = applyEnv({ KABIRO_AUTH_SECRET: signingSecret });
    const ca = await writeFixtureCa(directory, "ca.pem");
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
      beforeCall: async (method) => void (await before?.(method)),
      shouldLose: (method) => {
        if (lose !== method) return undefined;
        lose = undefined;
        return "Owned lost native reply";
      },
    });
    const [owned, forge] = [f, localForge];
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
          call: createSubstrateControl(call),
          provisionerCall: createSubstrateControl(call),
          forge: forge.forge,
          forgeConfig: forge.forgeConfig,
        }),
      loseNext: (method: string) => {
        lose = method;
      },
      beforeCall: (cb: (method: string) => Promise<void>) => {
        before = cb;
      },
      dispose: cleanup,
    };
  } catch (cause) {
    await cleanup();
    throw cause;
  }
}
