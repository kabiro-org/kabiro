import { chmod, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { runMigrations } from "#db/migrate";
import {
  createPersistentSubstrateControl,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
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
import { bootstrapOpenBao, unsealOpenBao } from "../kabiro/openbao-bootstrap";
import { runCommand } from "./command";
import { kubernetesCommand } from "./config";
import { inClusterKubernetesRequest, serviceAccountConfiguration } from "./kubernetes-api";

export { unsealOpenBao };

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
    await Bun.sleep(100);
  }
  throw new Error(`Service at ${new URL(url).origin} did not become ready`);
}

async function execute(args: readonly string[], input?: string) {
  const result = await runCommand(kubernetesCommand(args), input, {
    timeoutMS: 60_000,
    outputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
      .replace(/\b([a-f0-9]{32,}|[A-Za-z0-9_-]{36,})\b/g, "[redacted]")
      .trim()
      .slice(-240);
    throw new Error(
      detail
        ? `Kubernetes bootstrap operation failed (exit ${result.exitCode}): ${detail}`
        : `Kubernetes bootstrap operation failed (exit ${result.exitCode})`,
    );
  }
  return result.stdout.trim();
}

const BOOTSTRAP_OPENBAO_PREFIX = "openbao__";

async function hydrateBootstrapSecret(namespace: string, secretName: string, directory: string) {
  const res = await inClusterKubernetesRequest(
    "GET",
    `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(secretName)}`,
  );
  if (res.status === 404) return false;
  if (res.status < 200 || res.status >= 300)
    throw new Error(`Bootstrap state Secret lookup failed (${res.status})`);
  const parsed = z
    .object({ data: z.record(z.string(), z.string()).optional() })
    .parse(JSON.parse(res.body));
  const entries = Object.entries(parsed.data ?? {});
  if (entries.length === 0) return false;
  await mkdir(resolve(directory, "openbao"), { recursive: true, mode: 0o700 });
  for (const [key, b64] of entries) {
    if (!/^[a-zA-Z0-9._-]+$/.test(key) || key.includes("..")) continue;
    const rel = key.startsWith(BOOTSTRAP_OPENBAO_PREFIX)
      ? resolve(directory, "openbao", key.slice(BOOTSTRAP_OPENBAO_PREFIX.length))
      : resolve(directory, key);
    await writeFile(rel, Buffer.from(b64, "base64"), { mode: 0o600 });
  }
  return true;
}

async function persistBootstrapSecret(namespace: string, secretName: string, directory: string) {
  const data: Record<string, string> = {};
  const collect = async (dir: string, prefix: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
      const content = await readFile(resolve(dir, entry.name));
      data[`${prefix}${entry.name}`] = content.toString("base64");
    }
  };
  await collect(directory, "");
  await collect(resolve(directory, "openbao"), BOOTSTRAP_OPENBAO_PREFIX);
  if (Object.keys(data).length === 0) return;
  const secretPath = `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(secretName)}`;
  // JSON Patch atomically replaces /data so deleted keys (e.g. during domain migration)
  // are removed instead of being silently preserved by merge-patch.
  const patched = await inClusterKubernetesRequest(
    "PATCH",
    secretPath,
    [{ op: "replace", path: "/data", value: data }],
    { contentType: "application/json-patch+json" },
  );
  if (patched.status >= 200 && patched.status < 300) return;
  // Pre-created empty Secrets omit /data; "add" creates it when "replace" returns 422.
  if (patched.status === 422) {
    const added = await inClusterKubernetesRequest(
      "PATCH",
      secretPath,
      [{ op: "add", path: "/data", value: data }],
      { contentType: "application/json-patch+json" },
    );
    if (added.status >= 200 && added.status < 300) return;
    throw new Error(`Bootstrap state Secret update failed (${added.status})`);
  }
  throw new Error(`Bootstrap state Secret update failed (${patched.status})`);
}

const forgeTokenSchema = z.object({
  version: z.literal(2),
  mutation: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
  admin: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
});

async function startKubernetesInstallation() {
  const bootStart = Date.now();
  const directory = required("KABIRO_STATE_DIRECTORY");
  const readyFile = process.env["KABIRO_READY_FILE"] || "/tmp/kabiro-ready.json";
  const artifactsRaw =
    process.env["KABIRO_RUNTIME_ARTIFACTS"]?.trim() ||
    (await readFile(resolve("runtime-artifacts.json"), "utf8"));
  const artifacts = runtimeArtifactsSchema.parse(JSON.parse(artifactsRaw));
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

  const namespace = required("KABIRO_NAMESPACE");
  const serviceAccount = required("KABIRO_SERVICE_ACCOUNT");
  const release = required("KABIRO_HELM_RELEASE");
  const forgePod = required("KABIRO_FORGEJO_POD");
  const bootstrapSecret = process.env["KABIRO_BOOTSTRAP_SECRET"]?.trim() || "";
  if (
    ![namespace, serviceAccount, release, forgePod].every((value) =>
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
    ) ||
    (bootstrapSecret && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(bootstrapSecret))
  )
    throw new Error("Invalid Kubernetes installation identity");
  if (bootstrapSecret) {
    await hydrateBootstrapSecret(namespace, bootstrapSecret, directory);
  }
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
  else if (previousIdentity !== JSON.stringify(identity)) {
    if (process.env["KABIRO_ALLOW_DOMAIN_MIGRATION"] === "1") {
      console.warn(
        "Adopting updated installation identity (KABIRO_ALLOW_DOMAIN_MIGRATION=1); re-verifying Forgejo OIDC",
      );
      await writeFile(identityFile, JSON.stringify(identity), { mode: 0o600 });
      await rm(resolve(directory, "forge-identity-ready.json"), { force: true });
    } else {
      throw new Error(
        "Kubernetes installation identity changed; set allowDomainMigration=true to adopt the new domain/storageClass cleanly",
      );
    }
  }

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
    const res = await inClusterKubernetesRequest(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(forgePod)}`,
    );
    if (res.status < 200 || res.status >= 300)
      throw new Error(`Forgejo pod lookup failed (${res.status})`);
    const pod = z
      .object({
        metadata: z.object({
          uid: z.string(),
          labels: z.record(z.string(), z.string()),
        }),
      })
      .parse(JSON.parse(res.body));
    if (
      pod.metadata.labels["app.kubernetes.io/instance"] !== release ||
      pod.metadata.labels["app.kubernetes.io/component"] !== "forgejo"
    )
      throw new Error("Forgejo bootstrap refused a Pod outside this installation");
    return pod;
  }

  let forgePodVerified = false;
  async function shell(script: string) {
    if (!forgePodVerified) {
      await observedForgePod();
      forgePodVerified = true;
    }
    return execute(
      ["exec", "-i", forgePod, "-n", namespace, "-c", "forgejo", "--", "sh", "-s"],
      `set -eu\n${script}\n`,
    );
  }
  const forge = (args: string[]) => shell(`exec forgejo ${args.map(quote).join(" ")}`);

  // Eagerly parse/compile the server module graph in parallel with I/O bootstrap.
  const serverModuleTask = import("../../apps/kabiro/src/server");

  // Run independent bootstrap tasks in parallel so DB migration does not wait
  // behind OpenBao or Forgejo setup.
  const atespaceTask = (async () => {
    if (!nativeConfiguration.atespace) return;
    const atespace = nativeConfiguration.atespace;
    const editor = createPersistentSubstrateControl(nativeConfiguration.connection);
    const exists = await editor("GetAtespace", { atespace: { name: atespace } })
      .then(() => true)
      .catch((cause: unknown) => {
        if (cause instanceof SubstrateRPCError && cause.code === "NotFound") return false;
        throw cause;
      });
    if (!exists) {
      console.log(`Bootstrapping installation Substrate Atespace "${atespace}"`);
      const owner = createPersistentSubstrateControl(nativeConfiguration.provisioner);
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

  let persistChain = Promise.resolve();
  const flushBootstrapState = () => {
    if (!bootstrapSecret) return Promise.resolve();
    const next = persistChain.then(() =>
      persistBootstrapSecret(namespace, bootstrapSecret, directory),
    );
    persistChain = next.catch(() => undefined);
    return next;
  };

  const openbaoDirectory = resolve(directory, "openbao");
  const openbaoCAFile = required("KABIRO_OPENBAO_CA_FILE");
  const openbaoTask = bootstrapOpenBao({
    directory: openbaoDirectory,
    address: openbaoAddress,
    caFile: openbaoCAFile,
    onPersist: flushBootstrapState,
  }).then(async (res) => {
    await flushBootstrapState();
    return res;
  });

  const databaseTask = (async () => {
    await runMigrations();
    const database = createDatabase(1);
    try {
      console.log("Checking the installation's private object storage");
      await requireObjectStorage(database);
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
  token_name="$4"
  file="/var/lib/gitea/kabiro-bootstrap/$user-$token_name"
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
      forgejo admin user generate-access-token --username "$user" --token-name "$token_name" --scopes "$scopes" --raw > "$file.pending"
      [ -s "$file.pending" ]
      mv "$file.pending" "$file"
    fi
  fi
  cat "$file"
}
MUTATION_TOKEN="$(ensure_token kabiro-mutation 0 write:repository,write:user,write:package kabiro-kubernetes-v2)"
ADMIN_TOKEN="$(ensure_token kabiro-identity-control 1 all kabiro-kubernetes-v2)"
printf '%s\n%s\n' "$MUTATION_TOKEN" "$ADMIN_TOKEN"`);
    const [mutation = "", admin = ""] = output.split("\n").map((line) => line.trim());
    const parsed = forgeTokenSchema.parse({ version: 2, mutation, admin });
    await writeFile(cacheFile, JSON.stringify(parsed), { mode: 0o600 });
    await flushBootstrapState();
    return parsed;
  })();

  console.log("Preparing encrypted secrets and retained data services");
  const [openbao, forgeTokens, { startKabiroServer }] = await Promise.all([
    openbaoTask,
    forgeTokensTask,
    serverModuleTask,
    databaseTask,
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
  });

  // Run the HTTP server and lifecycle in this same Bun process (PID 1) instead
  // of spawning a duplicate child process that wastes ~140 MB idle RSS.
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
              const res = await inClusterKubernetesRequest(
                "DELETE",
                `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(forgePod)}`,
                deleteOptions,
              );
              if (res.status < 200 || res.status >= 300)
                throw new Error(`Forgejo pod reload failed (${res.status})`);
              const deadline = Date.now() + 120_000;
              while (Date.now() < deadline) {
                const current = await observedForgePod().catch(() => null);
                if (current && current.metadata.uid !== previous.metadata.uid) {
                  forgePodVerified = true;
                  await waitHTTP(new URL("/api/healthz", apiURL).href);
                  return;
                }
                await Bun.sleep(100);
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
    await flushBootstrapState();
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
