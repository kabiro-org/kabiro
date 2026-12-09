import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { runtimeIdentity } from "#domain/runtime";
import { developerIDEIdentity } from "#domain/workspace";
import { runEnvironmentCommand } from "#runtime-kubernetes/command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "#runtime-kubernetes/config";
import {
  createSubstrateControl,
  type SubstrateCall,
  SubstrateRPCError,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { runtimeArtifactEnvironment } from "../../scripts/kabiro/artifacts";
import {
  nativeLiveArtifacts,
  nativeLiveConfiguration,
  saveNativeLiveConfiguration,
} from "./native-project";
import { ownedTestDatabase } from "./postgres-server";
import { fixtureRuntime } from "./substrate";

export const ownedKabiroSigningSecret = "owned-process-auth-secret-not-a-production-credential";

function kabiroProcessCommand(entrypoint: string, args: string[] = []) {
  // Owned proofs pass their complete environment explicitly. Loading the
  // repository's .env here would reintroduce live models and credentials.
  return [process.execPath, "--no-env-file", entrypoint, ...args];
}

async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) throw new Error(`Owned Kabiro database ${args[0]} failed: ${error}`);
  return output.trim();
}

export async function eventually<T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  message: string,
  timeout = 10_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (accepts(value)) return value;
    await Bun.sleep(50);
  }
  throw new Error(message);
}

// Separate database and listener. Never restart the user's Kabiro or recover its runtimes.
export async function kabiroProcess(
  liveRuntime?: {
    runtimeHostImage: string;
    forgejoToken: string;
    artifactDirectory?: string;
  },
  modelOverrides?: {
    KABIRO_MODEL_IDS?: string;
    KABIRO_PROJECT_AGENT_MODEL?: string;
    KABIRO_AGENT_MODEL_ID?: string;
    KABIRO_MODEL_BASE_URL?: string;
    KABIRO_MODEL_API_KEY?: string;
    KABIRO_PLANNING_MODEL_BASE_URL?: string;
    KABIRO_PLANNING_MODEL_API_KEY?: string;
    KABIRO_BROWSER_TOOLS_IMAGE?: string;
    KABIRO_DEVELOPER_IDE_IMAGE?: string;
    KABIRO_EXECUTION_IDLE_MINUTES?: string;
    KABIRO_OPENBAO_URL?: string;
    KABIRO_OPENBAO_TOKEN_FILE?: string;
    KABIRO_OPENBAO_CA_FILE?: string;
    KABIRO_FORGEJO_API_URL?: string;
    KABIRO_FORGEJO_PUBLIC_URL?: string;
    KABIRO_FORGEJO_OWNER?: string;
    KABIRO_FORGEJO_ADMIN_TOKEN?: string;
    KABIRO_FORGE_ISSUER_URL?: string;
    KABIRO_FORGE_ISSUER_HOST?: string;
    KABIRO_FORGE_DISCOVERY_URL?: string;
    KABIRO_HOST?: string;
    KABIRO_GIT_IMPORT_ORIGINS?: string;
    KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION?: string;
    KABIRO_STARTER_IMAGES?: string;
  },
  retained?: { id: string; base: string },
) {
  if (
    retained &&
    (!/^[a-f0-9-]{36}$/.test(retained.id) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(retained.base))
  )
    throw new Error("Invalid retained owned Kabiro identity");
  const id = retained?.id ?? crypto.randomUUID();
  const nativeFile = modelOverrides?.KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION;
  let commissionedNative: ReturnType<typeof nativeLiveConfiguration> | undefined;
  if (liveRuntime) {
    if (!nativeFile)
      throw Error(
        "Live Kabiro proof requires its explicit owned Substrate installation configuration",
      );
    commissionedNative = nativeLiveConfiguration(
      await Bun.file(nativeFile).json(),
      `owned_${id.replaceAll("-", "")}`,
      modelOverrides ?? {},
    );
  }
  const publishedArtifacts =
    liveRuntime && commissionedNative
      ? await nativeLiveArtifacts(
          commissionedNative,
          liveRuntime.runtimeHostImage,
          liveRuntime.artifactDirectory,
        )
      : null;
  const publishedRuntimeImages = publishedArtifacts
    ? {
        KABIRO_BROWSER_TOOLS_IMAGE: publishedArtifacts["browser-tools"],
        KABIRO_DEVELOPER_IDE_IMAGE: publishedArtifacts["developer-ide"],
        ...(commissionedNative
          ? {
              KABIRO_STARTER_IMAGES: runtimeArtifactEnvironment(
                publishedArtifacts,
                nativeRuntimeArchitecture(commissionedNative.runtime),
              ).KABIRO_STARTER_IMAGES,
            }
          : {}),
      }
    : {};
  const container = `kabiro-owned-commit-process-${id}`;
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  let created = false;
  let shared: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
  let ownedDatabaseURL: string | undefined;
  let migrated = false;
  async function shutdown() {
    for (const child of processes) {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
    }
  }
  async function dispose() {
    await shutdown();
    if (commissionedNative && ownedDatabaseURL && migrated) {
      const previousURL = process.env["DATABASE_URL"];
      process.env["DATABASE_URL"] = ownedDatabaseURL;
      const database = createDatabase(1);
      if (previousURL === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = previousURL;
      try {
        await requireResetResourcesAbsent(
          await readResetResources(database),
          async (kind, name, namespace) => {
            const result = await runEnvironmentCommand(
              kubernetesCommand([
                "get",
                kind,
                name,
                ...(namespace ? ["-n", namespace] : []),
                "--ignore-not-found",
                "-o",
                "json",
              ]),
              kubernetesConnectionEnvironment(),
              { timeoutMS: 15_000, outputBytes: 1024 * 1024 },
            );
            if (result.exitCode !== 0)
              throw Error(
                "Native fixture cleanup inventory is unavailable; owned database retained",
              );
            return !!result.stdout.trim();
          },
        );
      } finally {
        await database.client.end({ timeout: 1 });
      }
    }
    if (shared) {
      await shared.dispose();
      shared = undefined;
      return;
    }
    if (!created) return;
    const owner = await docker(
      "inspect",
      "--format",
      '{{index .Config.Labels "kabiro.owned-commit-process"}}',
      container,
    );
    if (owner !== id) throw new Error("Owned Kabiro database cleanup refused");
    await docker("rm", "--force", container);
    created = false;
  }
  try {
    const sharedIdentity = process.env["KABIRO_TEST_POSTGRES"];
    if (sharedIdentity) {
      shared = await ownedTestDatabase(JSON.parse(sharedIdentity), id, Boolean(retained));
    } else if (retained) {
      const owner = await docker(
        "inspect",
        "--format",
        '{{index .Config.Labels "kabiro.owned-commit-process"}}',
        container,
      );
      if (owner !== id) throw new Error("Retained Kabiro database ownership differs");
    } else {
      console.info(`Owned Kabiro PostgreSQL intended: ${container}`);
      await docker(
        "run",
        "--detach",
        "--name",
        container,
        "--label",
        `kabiro.owned-commit-process=${id}`,
        "--env",
        "POSTGRES_USER=kabiro",
        "--env",
        "POSTGRES_PASSWORD=owned-process-not-a-secret",
        "--env",
        `POSTGRES_DB=owned_${id.replaceAll("-", "")}`,
        "--tmpfs",
        "/var/lib/postgresql/data",
        "--publish",
        "127.0.0.1::5432",
        "docker.io/library/postgres:16.14-bookworm@sha256:64154d0babcb1741988719e703419af0382b19953706149f9872fbd0f438efa8",
      );
    }
    created = !shared;
    const databasePort = shared
      ? ""
      : (await docker("port", container, "5432/tcp")).split(":").at(-1);
    if (!shared && (!databasePort || !/^\d+$/.test(databasePort)))
      throw new Error("Owned database port missing");
    const databaseURL =
      shared?.url ??
      `postgresql://kabiro:owned-process-not-a-secret@127.0.0.1:${databasePort}/owned_${id.replaceAll("-", "")}`;
    ownedDatabaseURL = databaseURL;
    const migration = shared
      ? undefined
      : Bun.spawn([process.execPath, "packages/db/src/migrate.ts"], {
          env: { ...process.env, DATABASE_URL: databaseURL },
          stdout: "ignore",
          stderr: "pipe",
        });
    const [error, status] = await Promise.all([
      migration ? new Response(migration.stderr).text() : "",
      migration?.exited ?? 0,
    ]);
    if (status !== 0) throw new Error(`Owned migration failed: ${error}`);
    migrated = true;
    const reservation = retained
      ? undefined
      : Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = retained ? Number(new URL(retained.base).port) : reservation?.port;
    if (!port) throw new Error("Owned Kabiro listener port missing");
    await reservation?.stop(true);
    const base = `http://127.0.0.1:${port}`;
    let nativeConfiguration = modelOverrides?.KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION;
    if (commissionedNative) {
      const directory = resolve(".kabiro/test-results/kabiro-process", id);
      await mkdir(directory, { recursive: true });
      nativeConfiguration = await saveNativeLiveConfiguration(
        resolve(directory, "substrate-live.json"),
        commissionedNative,
        !!retained,
      );
    }
    if (!nativeConfiguration) {
      const directory = resolve(".kabiro/test-results/kabiro-process", id);
      await mkdir(directory, { recursive: true });
      const caFile = resolve(directory, "fixture-native-ca.pem");
      await writeFile(
        caFile,
        "-----BEGIN CERTIFICATE-----\nowned-controller-fixture\n-----END CERTIFICATE-----\n",
        { mode: 0o600 },
      );
      nativeConfiguration = resolve(directory, "substrate.json");
      const connection = {
        bridge: resolve(directory, "unavailable-native-control"),
        endpoint: "127.0.0.1:1",
        serverName: "api.ate-system.svc",
        caFile,
        tokenFile: resolve(directory, "unavailable-native-token"),
      };
      // Planning/controller fixtures have no runtime server. Any accidental
      // native dispatch fails closed rather than contacting a retained cluster.
      await writeFile(
        nativeConfiguration,
        JSON.stringify({
          deployment: "owned-test",
          database: new URL(databaseURL).pathname.slice(1),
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
      ...process.env,
      DATABASE_URL: databaseURL,
      KABIRO_HOST: liveRuntime ? "0.0.0.0" : "127.0.0.1",
      KABIRO_PORT: String(port),
      KABIRO_BASE_URL: base,
      KABIRO_STATE_DIRECTORY: `.kabiro/test-results/kabiro-process/${id}`,
      KABIRO_ADMIN_EMAIL: `owned-${id}@kabiro.local`,
      KABIRO_ADMIN_PASSWORD: "owned-process-password-not-a-secret",
      KABIRO_AUTH_SECRET: ownedKabiroSigningSecret,
      KABIRO_FORGEJO_API_URL: liveRuntime
        ? "http://127.0.0.1:33030/api/v1/"
        : "http://127.0.0.1:9/api/v1/",
      KABIRO_FORGEJO_TOKEN: liveRuntime?.forgejoToken ?? "owned-unused-forge-token",
      KABIRO_FORGEJO_OWNER: liveRuntime ? "kabiro-mutation" : "owned-process-fixture",
      KABIRO_RUNTIME_HOST_IMAGE:
        liveRuntime?.runtimeHostImage ??
        `registry.example.invalid/owned-runtime@sha256:${"a".repeat(64)}`,
      KABIRO_MODEL_BASE_URL: liveRuntime
        ? process.env["KABIRO_MODEL_BASE_URL"]
        : "http://127.0.0.1:9/v1",
      KABIRO_MODEL_API_KEY: liveRuntime
        ? process.env["KABIRO_MODEL_API_KEY"]
        : "owned-unused-model-token",
      KABIRO_PLANNING_MODEL_BASE_URL: liveRuntime
        ? process.env["KABIRO_PLANNING_MODEL_BASE_URL"]
        : "",
      KABIRO_PLANNING_MODEL_API_KEY: liveRuntime
        ? process.env["KABIRO_PLANNING_MODEL_API_KEY"]
        : "",
      ...publishedRuntimeImages,
      ...modelOverrides,
      // An operator template must not overwrite this fixture's fresh database attribution.
      KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: nativeConfiguration,
    };
    if (modelOverrides?.KABIRO_FORGEJO_ADMIN_TOKEN) {
      environment.KABIRO_HOST = "0.0.0.0";
      environment.KABIRO_FORGE_ISSUER_HOST = "host.docker.internal";
      environment.KABIRO_FORGE_ISSUER_URL = `http://host.docker.internal:${port}/api/auth`;
      environment.KABIRO_FORGE_DISCOVERY_URL = `${environment.KABIRO_FORGE_ISSUER_URL}/.well-known/openid-configuration`;
    }
    return {
      base,
      id,
      databaseURL,
      nativeConfiguration,
      processes,
      shutdown,
      async pause() {
        await shutdown();
      },
      connect(max = 10) {
        const previousURL = process.env["DATABASE_URL"];
        try {
          process.env["DATABASE_URL"] = databaseURL;
          return createDatabase(max);
        } finally {
          if (previousURL === undefined) delete process.env["DATABASE_URL"];
          else process.env["DATABASE_URL"] = previousURL;
        }
      },
      async start(entrypoint = "apps/kabiro/src/server.ts", args: string[] = []) {
        const child = Bun.spawn(kabiroProcessCommand(entrypoint, args), {
          env: environment,
          stdout: "pipe",
          stderr: "pipe",
        });
        processes.push(child);
        // Drain without publishing credentials or raw auth/provider diagnostics.
        void new Response(child.stdout).text();
        void new Response(child.stderr).text();
        await eventually(
          async () => {
            if (child.exitCode !== null) throw new Error(`Owned Kabiro exited: ${child.exitCode}`);
            return fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(1_000) }).catch(
              () => null,
            );
          },
          (response) => response?.ok === true,
          "Owned Kabiro did not start",
          // Cold TypeScript/module preparation can exceed ten seconds under
          // concurrent proof load. Observe this same process, never replace it.
          30_000,
        );
        return child;
      },
      async signIn() {
        const response = await fetch(`${base}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify({
            email: environment.KABIRO_ADMIN_EMAIL,
            password: environment.KABIRO_ADMIN_PASSWORD,
          }),
        });
        if (!response.ok) throw new Error(`Owned sign-in failed: ${response.status}`);
        return response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
      },
      async kill(child: ReturnType<typeof Bun.spawn>) {
        if (!processes.includes(child)) throw new Error("Kabiro process is not owned");
        child.kill("SIGKILL");
        await child.exited;
      },
      dispose,
    };
  } catch (cause) {
    if (retained) {
      await shutdown();
    } else await dispose();
    throw cause;
  }
}

const kubernetesName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/);
const resetResources = z.strictObject({
  nativeScopes: z.array(
    z.strictObject({
      name: z.string().regex(/^fa-[a-f0-9]{32}$/),
      connection: substrateConnection,
    }),
  ),
  editorNamespaces: z.array(z.string().regex(/^kabiro-editor-[a-f0-9]{32}$/)),
  capacityPools: z.array(z.strictObject({ namespace: kubernetesName, name: kubernetesName })),
});
export type ResetResources = z.infer<typeof resetResources>;

/** Read the disposable database, never a cluster-wide ownership guess. */
async function readResetResources(database: ReturnType<typeof createDatabase>) {
  return database.client.begin(async (sql) => {
    const pending = await sql`SELECT id FROM kabiro.runtime_attempt
      WHERE state NOT IN ('stopped','failed') LIMIT 1`;
    const unsettled = await sql`SELECT id AS change_id FROM kabiro.change
      WHERE session_stop_pending OR session_state IN ('starting','working')
      UNION ALL SELECT change_id FROM kabiro.agent_turn
      WHERE state IN ('pending','dispatching','running','uncertain')
      UNION ALL SELECT change_id FROM kabiro.change_commit_operation
      WHERE state NOT IN ('succeeded','failed') LIMIT 1`;
    if (pending.length || unsettled.length)
      throw new Error("Reset refused: finish active runtimes and unconfirmed Coding Stop first");
    const uncertain = await sql`SELECT 1 FROM kabiro.runtime_attempt
      WHERE atespace IS NOT NULL AND (meta->>'createAttemptedAt') IS NOT NULL
        AND actor_uid IS NULL AND NOT COALESCE((meta->>'createRejected')::boolean, false)
      UNION ALL SELECT 1 FROM kabiro.substrate_provision p,
        LATERAL (VALUES (p.resources->'atespace'), (p.resources->'policy'), (p.resources->'template')) AS r(entry)
      WHERE r.entry->>'attemptedAt' IS NOT NULL
        AND NULLIF(r.entry->'value','null'::jsonb) IS NULL
        AND NOT COALESCE((r.entry->>'rejected')::boolean, false)
      UNION ALL SELECT 1 FROM kabiro.installation_setting
      WHERE key LIKE 'runtime_worker_capacity:%'
        AND payload#>>'{payload,attemptedAt}' IS NOT NULL
        AND NULLIF(payload#>'{result,pool}','null'::jsonb) IS NULL
        AND NOT COALESCE((payload#>>'{payload,rejected}')::boolean, false) LIMIT 1`;
    if (uncertain.length)
      throw new Error(
        "Reset refused: a native create outcome is unconfirmed; its original intent was retained",
      );
    // Include provisioning intents that never reached an Actor binding. An
    // uncertain create or partially created template is not an empty runtime.
    const scopes = await sql<{ name: string; connection: unknown }[]>`
      SELECT atespace AS name,meta#>'{bindingIntent,connection}' AS connection FROM kabiro.runtime_attempt
      WHERE atespace IS NOT NULL
      UNION
      SELECT 'fa-'||replace(runtime_attempt_id::text,'-',''),intent#>'{configuration,connection}'
        FROM kabiro.substrate_provision WHERE runtime_attempt_id IS NOT NULL`;
    const workspaces = await sql<
      { workspaceID: string; generation: number; connection: unknown }[]
    >`SELECT owner_id::text AS "workspaceID",generation::float8 AS generation,
      intent#>'{configuration,connection}' AS connection FROM kabiro.substrate_provision
      WHERE kind='workspace'`;
    const editors = await sql<{ userID: string; resourceID: string; epoch: number }[]>`
      SELECT scope_id AS "userID",payload->>'resourceId' AS "resourceID",
        (payload->>'serviceEpoch')::float8 AS epoch
      FROM kabiro.operation
      WHERE kind='workspace.developer_ide' AND scope_type='user'`;
    const pools = await sql<{ namespace: string; name: string }[]>`
      SELECT payload#>>'{payload,intent,pool,metadata,namespace}' AS namespace,
        payload#>>'{payload,intent,pool,metadata,name}' AS name FROM kabiro.installation_setting
      WHERE key LIKE 'runtime_worker_capacity:%'`;
    return resetResources.parse({
      nativeScopes: [
        ...scopes,
        ...workspaces.map((workspace) => ({
          name: `fa-${runtimeIdentity(workspace.workspaceID, workspace.generation).attemptID.replaceAll("-", "")}`,
          connection: workspace.connection,
        })),
      ],
      editorNamespaces: editors.map(
        (editor) => developerIDEIdentity(editor.userID, editor.epoch, editor.resourceID).namespace,
      ),
      capacityPools: pools,
    });
  });
}

/** Read-only. Reset never deletes native resources on the operator's behalf. */
export async function requireResetResourcesAbsent(
  input: ResetResources,
  observeKubernetes: (
    kind: "namespace" | "workerpool",
    name: string,
    namespace?: string,
  ) => Promise<boolean>,
  native: (
    connection: ResetResources["nativeScopes"][number]["connection"],
  ) => SubstrateCall = createSubstrateControl,
) {
  const resources = resetResources.parse(input);
  for (const scope of resources.nativeScopes) {
    let absent = false;
    try {
      await native(scope.connection)("GetAtespace", { atespace: { name: scope.name } });
    } catch (error) {
      if (!(error instanceof SubstrateRPCError) || error.code !== "NotFound") throw error;
      absent = true;
    }
    if (!absent)
      throw new Error(
        `Reset refused: native scope ${scope.name} still exists. Finish its exactly owned Substrate cleanup first`,
      );
  }
  for (const namespace of resources.editorNamespaces)
    if (await observeKubernetes("namespace", namespace))
      throw new Error(`Reset refused: Developer IDE Namespace ${namespace} still exists`);
  for (const pool of resources.capacityPools)
    if (await observeKubernetes("workerpool", pool.name, pool.namespace))
      throw new Error(
        `Reset refused: native capacity WorkerPool ${pool.namespace}/${pool.name} still exists`,
      );
}
