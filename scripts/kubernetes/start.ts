import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { runMigrations } from "#db/migrate";
import { runCommand } from "#runtime-kubernetes/command";
import { kubernetesCommand } from "#runtime-kubernetes/config";
import {
  inClusterKubernetesRequest,
  isInClusterKubernetes,
  runtimeVolumeClaimSpec,
  serviceAccountConfiguration,
} from "#runtime-kubernetes/kubernetes-api";
import { createSubstrateControl, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { finishInstallationMaintenance } from "../../apps/kabiro/src/platform/installation/maintenance";
import { requireObjectStorage } from "../../apps/kabiro/src/platform/storage/bootstrap";
import { runtimeArtifactEnvironment, runtimeArtifactsSchema } from "../kabiro/artifacts";
import { ensureLocalForgeIdentity } from "../kabiro/forge-identity";
import { installForgeBrowserLogout } from "../kabiro/forge-logout";
import {
  requireNativeForgeOrigin,
  requireNativeInstallation,
  requireNativeRuntimeArtifact,
  requireNativeStarterImages,
} from "../kabiro/native-installation";
import { bootstrapOpenBao } from "../kabiro/openbao-bootstrap";
import { waitForKabiro } from "../kabiro/readiness";

export async function verifyStateStorageWritable(stateDirectory: string): Promise<void> {
  const probePath = resolve(stateDirectory, `.storage-probe-${crypto.randomUUID()}`);
  const expected = randomBytes(64);
  const writer = await open(
    probePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let failed = false;
  try {
    try {
      await writer.writeFile(expected);
      await writer.sync();
    } finally {
      await writer.close();
    }
    const reader = await open(probePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const observed = await reader.readFile();
      if (!observed.equals(expected)) {
        throw new Error("Mounted state storage probe read-back mismatch");
      }
    } finally {
      await reader.close();
    }
  } catch (cause) {
    failed = true;
    throw cause;
  } finally {
    if (failed) await unlink(probePath).catch(() => {});
    else await unlink(probePath);
  }
}

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Configure ${name} before Kubernetes startup`);
  return value;
}

function quote(value: string) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

async function waitHTTP(url: string) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    const ready = response?.ok;
    await response?.body?.cancel();
    if (ready) return;
    await Bun.sleep(250);
  }
  throw new Error(`Service at ${new URL(url).origin} did not become ready`);
}

async function execute(args: readonly string[], input?: string) {
  const result = await runCommand(kubernetesCommand(args), input, {
    timeoutMS: 60_000,
    outputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0)
    throw new Error("Kubernetes bootstrap operation failed; sensitive diagnostics suppressed");
  return result.stdout.trim();
}

const useInClusterAPI = isInClusterKubernetes();

async function getServiceAccountUID(namespace: string, serviceAccount: string): Promise<string> {
  if (useInClusterAPI) {
    const res = await inClusterKubernetesRequest(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/serviceaccounts/${encodeURIComponent(serviceAccount)}`,
    );
    if (res.status >= 200 && res.status < 300) {
      return z.object({ metadata: z.object({ uid: z.uuid() }) }).parse(JSON.parse(res.body))
        .metadata.uid;
    }
  }
  return z
    .uuid()
    .parse(
      await execute([
        "get",
        "serviceaccount",
        serviceAccount,
        "-n",
        namespace,
        "-o",
        "jsonpath={.metadata.uid}",
      ]),
    );
}

async function applySecret(namespace: string, name: string, manifest: Record<string, unknown>) {
  if (useInClusterAPI) {
    const res = await inClusterKubernetesRequest(
      "PATCH",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}?fieldManager=kabiro-bootstrap&force=true`,
      manifest,
      { contentType: "application/apply-patch+yaml" },
    );
    if (res.status >= 200 && res.status < 300) return;
  }
  await execute(
    [
      "apply",
      "--server-side",
      "--force-conflicts",
      "--field-manager=kabiro-bootstrap",
      "-n",
      namespace,
      "-f",
      "-",
    ],
    JSON.stringify(manifest),
  );
}

const forgeTokenSchema = z.object({
  mutation: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
  admin: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
});

const openbaoSealStatusSchema = z.object({
  initialized: z.boolean(),
  sealed: z.boolean(),
});
const openbaoUnsealMaterialSchema = z.object({
  keys_base64: z.array(z.string().min(1)).length(1),
});

export async function unsealOpenBao(input: {
  directory: string;
  address: string;
  caFile: string;
  fetch?: (url: URL, options: RequestInit) => Promise<Response>;
}): Promise<"unsealed" | "already-unsealed" | "uninitialized"> {
  const address = new URL(input.address);
  if (address.protocol !== "https:" || address.username || address.password)
    throw new Error("OpenBao requires authenticated TLS");
  const ca = await readFile(input.caFile, "utf8");
  const request = input.fetch ?? fetch;
  const statusOptions = {
    method: "GET",
    redirect: "error" as const,
    signal: AbortSignal.timeout(5_000),
    tls: { ca },
  };
  const statusResponse = await request(new URL("/v1/sys/seal-status", address), statusOptions);
  if (!statusResponse.ok) {
    await statusResponse.body?.cancel();
    throw new Error(`OpenBao seal-status returned HTTP ${statusResponse.status}`);
  }
  const status = openbaoSealStatusSchema.parse(await statusResponse.json());
  if (!status.initialized) return "uninitialized";
  if (!status.sealed) return "already-unsealed";
  const bootstrap = openbaoUnsealMaterialSchema.parse(
    JSON.parse(await readFile(resolve(input.directory, "bootstrap.json"), "utf8")),
  );
  const unsealOptions = {
    method: "POST",
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000),
    tls: { ca },
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: bootstrap.keys_base64[0] }),
  };
  const unsealResponse = await request(new URL("/v1/sys/unseal", address), unsealOptions);
  if (!unsealResponse.ok) {
    await unsealResponse.body?.cancel();
    throw new Error(`OpenBao unseal returned HTTP ${unsealResponse.status}`);
  }
  await unsealResponse.body?.cancel();
  return "unsealed";
}

async function startKubernetesInstallation() {
  const bootStart = Date.now();
  const directory = required("KABIRO_STATE_DIRECTORY");
  const readyFile = process.env["KABIRO_READY_FILE"] || "/tmp/kabiro-ready.json";
  const artifacts = runtimeArtifactsSchema.parse(
    JSON.parse(await readFile(resolve("runtime-artifacts.json"), "utf8")),
  );
  const nativeConfiguration = requireNativeInstallation(process.env, {
    editorPrincipal: `user:system:serviceaccount:${required("KABIRO_NAMESPACE")}:${required("KABIRO_SERVICE_ACCOUNT")}`,
  });
  requireNativeForgeOrigin(process.env, nativeConfiguration);
  requireNativeRuntimeArtifact(nativeConfiguration, artifacts);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  if ((await realpath(directory)) !== resolve(directory))
    throw new Error("Kabiro state must not be redirected");
  await rm(readyFile, { force: true });
  const connectionDirectory = "/tmp/kabiro-kubernetes";
  await mkdir(connectionDirectory, { recursive: true, mode: 0o700 });
  const kubeconfig = resolve(connectionDirectory, "config.json");
  await writeFile(kubeconfig, JSON.stringify(serviceAccountConfiguration()), { mode: 0o600 });
  if (required("KUBECONFIG") !== kubeconfig || required("KABIRO_KUBERNETES_CONTEXT") !== "kabiro")
    throw new Error("Use the chart's projected ServiceAccount connection configuration");
  runtimeVolumeClaimSpec();

  const namespace = required("KABIRO_NAMESPACE");
  const serviceAccount = required("KABIRO_SERVICE_ACCOUNT");
  const release = required("KABIRO_HELM_RELEASE");
  const forgePod = required("KABIRO_FORGEJO_POD");
  if (
    ![namespace, serviceAccount, release, forgePod].every((value) =>
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
    )
  )
    throw new Error("Invalid Kubernetes installation identity");
  const kabiroURL = required("KABIRO_BASE_URL");
  const internalURL = required("KABIRO_INTERNAL_URL");
  const forgeURL = required("KABIRO_FORGEJO_PUBLIC_URL");
  const apiURL = required("KABIRO_FORGEJO_API_URL");
  const identity = {
    runtime: "substrate",
    namespace,
    release,
    kabiroURL,
    forgeURL,
    storageClass: process.env["KABIRO_STORAGE_CLASS"] ?? "",
  };
  const identityFile = resolve(directory, "kubernetes-installation.json");
  const previousIdentity = await readFile(identityFile, "utf8").catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    },
  );
  if (previousIdentity === null)
    await writeFile(identityFile, JSON.stringify(identity), { mode: 0o600, flag: "wx" });
  else if (previousIdentity !== JSON.stringify(identity))
    throw new Error("Kubernetes installation identity changed; retained state was not adopted");

  const runtimeEnvironment = runtimeArtifactEnvironment(
    artifacts,
    nativeRuntimeArchitecture(nativeConfiguration.runtime),
  );
  if (process.env["KABIRO_STARTER_IMAGES"])
    runtimeEnvironment.KABIRO_STARTER_IMAGES = JSON.stringify(requireNativeStarterImages());

  const openbaoAddress = required("KABIRO_OPENBAO_URL");
  const openbaoName = new URL(openbaoAddress).hostname.split(".")[0] ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}-openbao$/.test(openbaoName))
    throw new Error("Invalid OpenBao Service name");

  async function observedForgePod() {
    let raw: string;
    if (useInClusterAPI) {
      const res = await inClusterKubernetesRequest(
        "GET",
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(forgePod)}`,
      );
      if (res.status < 200 || res.status >= 300)
        throw new Error(`Forgejo pod lookup failed (${res.status})`);
      raw = res.body;
    } else {
      raw = await execute(["get", "pod", forgePod, "-n", namespace, "-o", "json"]);
    }
    const pod = z
      .object({
        metadata: z.object({
          uid: z.string(),
          labels: z.record(z.string(), z.string()),
        }),
      })
      .parse(JSON.parse(raw));
    if (
      pod.metadata.labels["app.kubernetes.io/instance"] !== release ||
      pod.metadata.labels["app.kubernetes.io/component"] !== "forgejo"
    )
      throw new Error("Forgejo bootstrap refused a Pod outside this installation");
    return pod;
  }

  async function shell(script: string) {
    await observedForgePod();
    return execute(
      ["exec", "-i", forgePod, "-n", namespace, "-c", "forgejo", "--", "sh", "-s"],
      `set -eu\n${script}\n`,
    );
  }
  const forge = (args: string[]) => shell(`exec forgejo ${args.map(quote).join(" ")}`);

  // Run independent bootstrap tasks in parallel so DB migration does not wait
  // behind the storage probe or Forgejo setup.
  const atespaceTask = (async () => {
    if (!nativeConfiguration.atespace) return;
    const atespace = nativeConfiguration.atespace;
    const editor = createSubstrateControl(nativeConfiguration.connection);
    const exists = await editor("GetAtespace", { atespace: { name: atespace } })
      .then(() => true)
      .catch((cause: unknown) => {
        if (cause instanceof SubstrateRPCError && cause.code === "NotFound") return false;
        throw cause;
      });
    if (!exists) {
      console.log(`Bootstrapping installation Substrate Atespace "${atespace}"`);
      const owner = createSubstrateControl(nativeConfiguration.provisioner);
      await owner("CreateAtespace", { atespace: { metadata: { name: atespace } } }).catch(
        (cause: unknown) => {
          if (!(cause instanceof SubstrateRPCError && cause.code === "AlreadyExists")) throw cause;
        },
      );
      await owner("CreateAtespaceAccessPolicy", {
        atespace: { name: atespace },
        accessPolicy: {
          metadata: { name: "default" },
          bindings: [{ role: "editor", members: [nativeConfiguration.editorPrincipal] }],
        },
      }).catch((cause: unknown) => {
        if (!(cause instanceof SubstrateRPCError && cause.code === "AlreadyExists")) throw cause;
      });
    }
  })();

  const storageProbeTask = (async () => {
    console.log("Checking the installation's mounted state storage");
    await verifyStateStorageWritable(directory);
  })();

  const openbaoDirectory = resolve(directory, "openbao");
  const openbaoCAFile = required("KABIRO_OPENBAO_CA_FILE");
  const openbaoTask = (async () => {
    const bootstrapped = await bootstrapOpenBao({
      directory: openbaoDirectory,
      address: openbaoAddress,
      caFile: openbaoCAFile,
    });
    const secretName = `${openbaoName.slice(0, -"-openbao".length)}-backup-openbao`;
    await applySecret(namespace, secretName, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: secretName,
        labels: {
          "app.kubernetes.io/name": "kabiro",
          "app.kubernetes.io/instance": release,
          "app.kubernetes.io/component": "backup",
        },
      },
      data: {
        "role-id": Buffer.from(bootstrapped.backup.role_id).toString("base64"),
        "secret-id": Buffer.from(bootstrapped.backup.secret_id).toString("base64"),
      },
    });
    return bootstrapped;
  })();

  const databaseTask = (async () => {
    await runMigrations();
    const database = createDatabase(1);
    try {
      console.log("Checking the installation's private object storage");
      await requireObjectStorage(database, directory);
      await finishInstallationMaintenance(database);
    } finally {
      await database.client.end();
    }
  })();

  const forgeTokensTask = (async () => {
    await waitHTTP(new URL("/api/healthz", apiURL).href);
    const cacheFile = resolve(directory, "forgejo-tokens.json");
    const cached = await readFile(cacheFile, "utf8")
      .then((raw) => forgeTokenSchema.parse(JSON.parse(raw)))
      .catch(() => null);
    if (cached) return cached;

    // Single combined exec creates both Forgejo service users and tokens idempotently.
    const output = await shell(`umask 077
mkdir -p /var/lib/gitea/kabiro-bootstrap
USERS="$(forgejo admin user list)"
ensure_token() {
  user="$1"
  is_admin="$2"
  scopes="$3"
  file="/var/lib/gitea/kabiro-bootstrap/$user"
  if ! printf '%s\n' "$USERS" | grep -qw "$user"; then
    if [ "$is_admin" = "1" ]; then
      forgejo admin user create --username "$user" --random-password --email "$user@kabiro.invalid" --must-change-password=false --admin >/dev/null
    else
      forgejo admin user create --username "$user" --random-password --email "$user@kabiro.invalid" --must-change-password=false >/dev/null
    fi
  fi
  if [ ! -s "$file" ]; then
    if [ -s "$file.pending" ]; then
      mv "$file.pending" "$file"
    else
      [ ! -e "$file.intended" ] || { echo 'Token creation is unconfirmed' >&2; exit 1; }
      : > "$file.intended"
      forgejo admin user generate-access-token --username "$user" --token-name kabiro-kubernetes --scopes "$scopes" --raw > "$file.pending"
      [ -s "$file.pending" ]
      mv "$file.pending" "$file"
    fi
  fi
  cat "$file"
}
MUTATION_TOKEN="$(ensure_token kabiro-mutation 0 write:repository,write:user)"
ADMIN_TOKEN="$(ensure_token kabiro-identity-control 1 all)"
printf '%s\n%s\n' "$MUTATION_TOKEN" "$ADMIN_TOKEN"`);
    const [mutation = "", admin = ""] = output.split("\n").map((line) => line.trim());
    const parsed = forgeTokenSchema.parse({ mutation, admin });
    await writeFile(cacheFile, JSON.stringify(parsed), { mode: 0o600 });
    return parsed;
  })();

  console.log("Preparing encrypted secrets and retained data services");
  const [planningCacheEpoch, openbao, forgeTokens] = await Promise.all([
    getServiceAccountUID(namespace, serviceAccount),
    openbaoTask,
    forgeTokensTask,
    databaseTask,
    storageProbeTask,
    atespaceTask,
  ]);

  const startupID = crypto.randomUUID();
  Object.assign(process.env, runtimeEnvironment, {
    KABIRO_OPENBAO_TOKEN_FILE: openbao.tokenFile,
    KABIRO_OPENBAO_MOUNT: "kabiro",
    KABIRO_WIKI_WEBHOOK_URL: internalURL,
    KABIRO_FORGEJO_TOKEN: forgeTokens.mutation,
    KABIRO_FORGEJO_ADMIN_TOKEN: forgeTokens.admin,
    KABIRO_STARTUP_ID: startupID,
    KABIRO_READY_FILE: readyFile,
    KABIRO_PLANNING_CACHE_EPOCH: planningCacheEpoch,
  });

  // Run the HTTP server and lifecycle in this same Bun process (PID 1) instead
  // of spawning a duplicate child process that wastes ~140 MB idle RSS.
  const { startKabiroServer } = await import("../../apps/kabiro/src/server");
  const serverHandle = await startKabiroServer();

  let stopping = false;
  let sealCheckInFlight = false;
  let exitCode: number | null = null;
  const shutdownRequested = Promise.withResolvers<number>();
  const sealCheckTimer = setInterval(() => {
    if (stopping || sealCheckInFlight) return;
    sealCheckInFlight = true;
    void unsealOpenBao({
      directory: openbaoDirectory,
      address: openbaoAddress,
      caFile: openbaoCAFile,
    })
      .then((outcome) => {
        if (outcome === "unsealed") {
          console.log("Detected sealed OpenBao instance; unsealed automatically");
        }
      })
      .catch((cause: unknown) => {
        if (!stopping) {
          console.warn(
            `OpenBao seal check failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      })
      .finally(() => {
        sealCheckInFlight = false;
      });
  }, 30_000);
  sealCheckTimer.unref?.();

  let shutdownDone: Promise<void> | undefined;
  const stop = (code = 0) => {
    if (!stopping) {
      stopping = true;
      exitCode = code;
      clearInterval(sealCheckTimer);
      void rm(readyFile, { force: true });
      shutdownRequested.resolve(code);
    }
    shutdownDone ??= serverHandle.close();
    return shutdownDone;
  };
  const onSignal = () => {
    void stop(0);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  let startupError: unknown;
  let shutdownExitCode: number | undefined;
  try {
    const loopback = `http://127.0.0.1:${process.env["KABIRO_PORT"] ?? "3000"}`;
    await waitForKabiro({
      server: {
        get exitCode() {
          return exitCode;
        },
        exited: shutdownRequested.promise,
      },
      baseURL: loopback,
      startupID,
    });
    const sourceFile = resolve(directory, "forge-identity.json");
    const retainedSource = await readFile(sourceFile, "utf8").catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      },
    );
    // Skip redundant Forgejo identity execs on warm rollouts once the OIDC source is confirmed.
    const warmForgeIdentity =
      retainedSource !== null &&
      previousIdentity !== null &&
      (await readFile(resolve(directory, "forge-identity-ready.json"), "utf8").catch(
        () => null,
      )) === JSON.stringify({ kabiroURL, forgeURL });

    const forgeIdentityTask = warmForgeIdentity
      ? Promise.resolve()
      : (async () => {
          const configured = await ensureLocalForgeIdentity({
            kabiroURL,
            transportURL: loopback,
            forgeURL,
            discoveryURL: required("KABIRO_FORGE_DISCOVERY_URL"),
            email: required("KABIRO_ADMIN_EMAIL"),
            password: required("KABIRO_ADMIN_PASSWORD"),
            signingKey: required("KABIRO_AUTH_SECRET"),
            ...(retainedSource
              ? {
                  retainedSourceID: z
                    .object({ sourceID: z.number().int().positive() })
                    .parse(JSON.parse(retainedSource)).sourceID,
                }
              : {}),
            execute: forge,
            reload: async () => {
              const previous = await observedForgePod();
              const deleteOptions = {
                apiVersion: "v1",
                kind: "DeleteOptions",
                preconditions: { uid: previous.metadata.uid },
              };
              if (useInClusterAPI) {
                const res = await inClusterKubernetesRequest(
                  "DELETE",
                  `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(forgePod)}`,
                  deleteOptions,
                );
                if (res.status < 200 || res.status >= 300)
                  throw new Error(`Forgejo pod reload failed (${res.status})`);
              } else {
                await execute(
                  [
                    "delete",
                    "--raw",
                    `/api/v1/namespaces/${namespace}/pods/${forgePod}`,
                    "-f",
                    "-",
                  ],
                  JSON.stringify(deleteOptions),
                );
              }
              const deadline = Date.now() + 120_000;
              while (Date.now() < deadline) {
                const current = await observedForgePod().catch(() => null);
                if (current && current.metadata.uid !== previous.metadata.uid) {
                  await waitHTTP(new URL("/api/healthz", apiURL).href);
                  return;
                }
                await Bun.sleep(250);
              }
              throw new Error("Forgejo did not confirm its owned identity reload");
            },
            installLogout: () =>
              installForgeBrowserLogout({
                kabiroURL,
                execute: (args) => shell(args.map(quote).join(" ")),
                copy: async (source, destination) => {
                  await shell(
                    `printf '%s' ${quote(await readFile(source, "utf8"))} > ${quote(destination)}`,
                  );
                },
              }),
          });
          await writeFile(sourceFile, JSON.stringify(configured), { mode: 0o600 });
          await writeFile(
            resolve(directory, "forge-identity-ready.json"),
            JSON.stringify({ kabiroURL, forgeURL }),
            { mode: 0o600 },
          );
        })();

    await forgeIdentityTask;
    if (!stopping) {
      await writeFile(readyFile, JSON.stringify({ startupID }), { mode: 0o600 });
      console.log(
        `Kabiro Kubernetes installation is ready in ${((Date.now() - bootStart) / 1000).toFixed(1)}s`,
      );
      shutdownExitCode = await shutdownRequested.promise;
      process.exitCode = shutdownExitCode;
    } else if (exitCode !== null) {
      shutdownExitCode = exitCode;
      process.exitCode = exitCode;
    }
  } catch (cause) {
    if (!stopping) {
      startupError = cause;
      throw cause;
    }
    if (exitCode !== null) {
      shutdownExitCode = exitCode;
      process.exitCode = exitCode;
    }
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await rm(readyFile, { force: true });
    await stop(startupError ? 1 : 0);
    if (shutdownExitCode !== undefined) process.exit(shutdownExitCode);
  }
}

if (import.meta.main) await startKubernetesInstallation();
