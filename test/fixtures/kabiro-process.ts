import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createDatabase } from "#db/client";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { startLocalForgeGitServer } from "./file-git";
import { initGitRepo, signInCookie, withEnvSync, writeFixtureCa } from "./integration-helpers";
import { LOCAL_RUNTIME_BRIDGE_PATH } from "./local-runtime-bridge";
import { nativeProjectTemplate } from "./native-project";
import { ownedTestDatabase, resolveTestPostgres } from "./postgres-server";
import { fixtureRuntime } from "./substrate";

const ownedKabiroSigningSecret = "owned-process-auth-secret-not-a-production-credential";

export async function eventually<T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  message = "Owned process assertion did not become true",
  timeout = 15_000,
) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline; ) {
    const value = await read();
    if (accepts(value)) return value;
    await Bun.sleep(50);
  }
  throw new Error(message);
}

type KabiroProcessOverrides = {
  [key: string]: string | boolean | undefined;
  enableLocalRuntime?: boolean;
};

export async function kabiroProcess(modelOverrides?: KabiroProcessOverrides) {
  const id = crypto.randomUUID();
  const stateDirectory = resolve(".kabiro/test-results/kabiro-process", id);
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  let pg: Awaited<ReturnType<typeof resolveTestPostgres>> | undefined;
  let shared: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
  let localForge: ReturnType<typeof startLocalForgeGitServer> | undefined;
  const shutdown = async () => {
    for (const child of processes) {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
    }
  };
  const dispose = async () => {
    await shutdown();
    await localForge?.close().catch(() => {});
    localForge = undefined;
    try {
      await shared?.dispose();
    } finally {
      shared = undefined;
      await pg?.dispose();
      pg = undefined;
      await rm(stateDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };
  try {
    pg = await resolveTestPostgres();
    shared = await ownedTestDatabase(pg.identity, id);
    const databaseURL = shared.url;
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port;
    await reservation.stop(true);
    if (!port) throw new Error("Owned Kabiro listener port missing");
    const base = `http://127.0.0.1:${port}`;
    const { enableLocalRuntime, ...rawOverrides } = modelOverrides ?? {};
    const envOverrides = Object.fromEntries(
      Object.entries(rawOverrides).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    let forgeRepositoryURL: string | undefined;
    const runtimeForgeOverrides: Record<string, string> = {};
    let nativeConfiguration = envOverrides["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
    if (!nativeConfiguration) {
      await mkdir(stateDirectory, { recursive: true });
      const caFile = await writeFixtureCa(stateDirectory, "fixture-native-ca.pem");
      nativeConfiguration = resolve(stateDirectory, "substrate.json");
      let bridgePath = resolve(stateDirectory, "unavailable-native-control");
      if (enableLocalRuntime) {
        const [repoDir, workRoot] = [
          resolve(stateDirectory, "seed-repo"),
          resolve(stateDirectory, "workspaces"),
        ];
        await mkdir(workRoot, { recursive: true });
        await initGitRepo(repoDir, {
          "README.md": "# Kabiro E2E Workspace\n\nLive Static Theia workspace repository.\n",
          "src/app.ts": 'export const greeting = "Hello from Static Theia";\n',
          "package.json": JSON.stringify({ name: "kabiro-e2e-workspace", private: true }, null, 2),
          [nativeProjectTemplate.path]: nativeProjectTemplate.content,
          ".kabiro/system.json": JSON.stringify({
            version: 1,
            primaryApp: "web",
            apps: [
              {
                id: "web",
                label: "Web App",
                command: ["node", "server.mjs"],
                port: 4321,
                healthPath: "/",
              },
            ],
          }),
        });
        localForge = startLocalForgeGitServer(repoDir);
        forgeRepositoryURL = localForge.repositoryURL;
        Object.assign(runtimeForgeOverrides, {
          KABIRO_FORGEJO_API_URL: localForge.apiURL,
          KABIRO_FORGEJO_PUBLIC_URL: localForge.origin,
          KABIRO_FORGEJO_OWNER: "owned",
        });
        const connectorBin = resolve(stateDirectory, "kabiro-local-connector");
        const buildRes = Bun.spawnSync(
          ["go", "build", "-o", connectorBin, "./cmd/kabiro-local-connector"],
          {
            cwd: resolve(process.cwd(), "services/runtime-connector"),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        if (buildRes.exitCode !== 0)
          throw new Error(
            `Failed to build kabiro-local-connector: ${Buffer.from(buildRes.stderr).toString("utf8")}`,
          );
        bridgePath = resolve(stateDirectory, "local-substrate-bridge.sh");
        await writeFile(
          bridgePath,
          `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${LOCAL_RUNTIME_BRIDGE_PATH}" "${base}" "${workRoot}" "${connectorBin}" "${repoDir}"\n`,
          { mode: 0o755 },
        );
        await chmod(bridgePath, 0o755);
      }
      const connection = {
        bridge: bridgePath,
        endpoint: enableLocalRuntime ? `127.0.0.1:${port}` : "127.0.0.1:1",
        caFile,
        tokenFile: resolve(stateDirectory, "unavailable-native-token"),
      };
      await writeFile(
        nativeConfiguration,
        JSON.stringify({
          connection,
          provisioner: connection,
          editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
          connectorURL: "wss://owned-kabiro.test/internal/runtime-connect",
          kabiroCAFile: caFile,
          workloadImage: `registry.example.invalid/owned-runtime@sha256:${"a".repeat(64)}`,
          profile: "nightly-20261109-975fb172241c",
          runtime: fixtureRuntime,
          workerSelector: {
            "kabiro.runtime/profile": "nightly-20261109-975fb172241c",
            "kabiro.dev/deployment": id,
          },
          egressHosts: [],
        }),
        { mode: 0o600 },
      );
    }
    const environment = {
      ...verificationEnvironment(process.env),
      DATABASE_URL: databaseURL,
      KABIRO_HOST: envOverrides["KABIRO_FORGEJO_ADMIN_TOKEN"] ? "0.0.0.0" : "127.0.0.1",
      KABIRO_PORT: String(port),
      KABIRO_BASE_URL: base,
      KABIRO_STATE_DIRECTORY: `.kabiro/test-results/kabiro-process/${id}`,
      KABIRO_ADMIN_EMAIL: `owned-${id}@kabiro.local`,
      KABIRO_ADMIN_PASSWORD: "owned-process-password-not-a-secret",
      KABIRO_AUTH_SECRET: ownedKabiroSigningSecret,
      KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
      KABIRO_FORGEJO_TOKEN: "owned-unused-forge-token",
      KABIRO_FORGEJO_OWNER: "owned-process-fixture",
      KABIRO_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
      KABIRO_MODEL_API_KEY: "owned-unused-model-token",
      KABIRO_PLANNING_MODEL_BASE_URL: "",
      KABIRO_PLANNING_MODEL_API_KEY: "",
      ...(process.env["KABIRO_DEVELOPER_IDE_DIR"] && {
        KABIRO_DEVELOPER_IDE_DIR: process.env["KABIRO_DEVELOPER_IDE_DIR"],
      }),
      ...runtimeForgeOverrides,
      ...envOverrides,
      ...(enableLocalRuntime ? { KABIRO_ALLOW_LOOPBACK_ACTORS: "1" } : {}),
      KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: nativeConfiguration,
    };
    return {
      base,
      id,
      databaseURL,
      forgeRepositoryURL,
      nativeConfiguration,
      processes,
      shutdown,
      connect: (max = 10) => withEnvSync({ DATABASE_URL: databaseURL }, () => createDatabase(max)),
      async start(entrypoint = "apps/kabiro/src/server.ts", args: string[] = []) {
        const child = Bun.spawn([process.execPath, "--no-env-file", entrypoint, ...args], {
          env: environment,
          stdout: "pipe",
          stderr: "pipe",
        });
        processes.push(child);
        void new Response(child.stdout).text();
        void new Response(child.stderr).text();
        await eventually(
          async () => {
            if (child.exitCode !== null) throw new Error(`Owned Kabiro exited: ${child.exitCode}`);
            return fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(1_000) }).catch(
              () => null,
            );
          },
          (r) => r?.ok === true,
          "Owned Kabiro did not start",
          30_000,
        );
        return child;
      },
      signIn: () =>
        signInCookie(base, environment.KABIRO_ADMIN_EMAIL, environment.KABIRO_ADMIN_PASSWORD),
      async kill(child: ReturnType<typeof Bun.spawn>) {
        if (!processes.includes(child)) throw new Error("Kabiro process is not owned");
        child.kill("SIGKILL");
        await child.exited;
      },
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
