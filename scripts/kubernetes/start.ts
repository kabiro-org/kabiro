import { chmod, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { runMigrations } from "#db/migrate";
import { nativeRuntimeArchitecture } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { runtimeArtifactEnvironment, runtimeArtifactsSchema } from "../kabiro/artifacts";
import {
  requireNativeForgeOrigin,
  requireNativeInstallation,
  requireNativeRuntimeArtifact,
  requireNativeStarterImages,
} from "../kabiro/native-installation";
import { bootstrapOpenBao, unsealOpenBao } from "../kabiro/openbao-bootstrap";
import { inClusterKubernetesRequest } from "./kubernetes-api";

export { unsealOpenBao };

const K8S_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BAO_PREFIX = "openbao__";
const FORGE_TOKEN_NAME = "kabiro-kubernetes-v2";
const ok = (s: number) => s >= 200 && s < 300;
const k8sSecretPath = (ns: string, name: string) =>
  `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(name)}`;
const reqEnv = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Configure ${name} before Kubernetes startup`);
  return v;
};

async function hydrateSecret(ns: string, name: string, dir: string) {
  const res = await inClusterKubernetesRequest("GET", k8sSecretPath(ns, name));
  if (res.status === 404) return;
  if (!ok(res.status)) throw new Error(`Bootstrap state Secret lookup failed (${res.status})`);
  const { data } = z
    .object({ data: z.record(z.string(), z.string()).optional() })
    .parse(JSON.parse(res.body));
  const entries = Object.entries(data ?? {});
  if (!entries.length) return;
  await mkdir(resolve(dir, "openbao"), { recursive: true, mode: 0o700 });
  for (const [k, b64] of entries) {
    if (!/^[a-zA-Z0-9._-]+$/.test(k) || k.includes("..")) continue;
    const dst = k.startsWith(BAO_PREFIX)
      ? resolve(dir, "openbao", k.slice(BAO_PREFIX.length))
      : resolve(dir, k);
    await writeFile(dst, Buffer.from(b64, "base64"), { mode: 0o600 });
  }
}

async function persistSecret(ns: string, name: string, dir: string) {
  const data: Record<string, string> = {};
  for (const [d, pre] of [
    [dir, ""],
    [resolve(dir, "openbao"), BAO_PREFIX],
  ] as const)
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => []))
      if (e.isFile() && !e.name.startsWith(".") && !e.name.endsWith(".tmp"))
        data[`${pre}${e.name}`] = (await readFile(resolve(d, e.name))).toString("base64");
  if (!Object.keys(data).length) return;
  const path = k8sSecretPath(ns, name);
  const patch = (op: "replace" | "add") =>
    inClusterKubernetesRequest("PATCH", path, [{ op, path: "/data", value: data }], {
      contentType: "application/json-patch+json",
    });
  let res = await patch("replace");
  if (res.status === 422) res = await patch("add");
  if (!ok(res.status)) throw new Error(`Bootstrap state Secret update failed (${res.status})`);
}

const forgeTokenSchema = z.object({
  version: z.literal(2),
  mutation: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
  admin: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/),
});
const forgeTokenResponseSchema = z.object({ sha1: z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/) });
const forgeTokenListSchema = z.array(z.object({ id: z.number().int(), name: z.string() }));

export async function mintForgeToken(
  apiURL: string,
  username: string,
  password: string,
  scopes: readonly string[],
  opts: { deadline?: number; retryDelayMS?: number; fetchImpl?: typeof fetch } = {},
) {
  const base = apiURL.endsWith("/") ? apiURL : `${apiURL}/`;
  const tokensURL = new URL(`users/${encodeURIComponent(username)}/tokens`, base).href;
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const doFetch = opts.fetchImpl ?? fetch;
  const deadline = opts.deadline ?? Date.now() + 180_000;
  const retryDelayMS = opts.retryDelayMS ?? 500;
  let clearedExisting = false;

  while (true) {
    const res = await doFetch(tokensURL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { authorization, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ name: FORGE_TOKEN_NAME, scopes }),
    }).catch(() => null);

    if (res && ok(res.status)) return forgeTokenResponseSchema.parse(await res.json()).sha1;

    if ((res?.status === 400 || res?.status === 422) && !clearedExisting) {
      await res.body?.cancel();
      const listRes = await doFetch(tokensURL, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: { authorization, accept: "application/json" },
      }).catch(() => null);
      if (!listRes || !ok(listRes.status)) {
        const listStatus = listRes?.status ?? 0;
        await listRes?.body?.cancel();
        if (listStatus !== 0 && listStatus !== 401 && listStatus !== 404 && listStatus < 500)
          throw new Error(`Forgejo token lookup for ${username} failed (${listStatus})`);
        if (Date.now() >= deadline)
          throw new Error(
            `Forgejo token lookup for ${username} did not succeed before deadline (last status ${listStatus})`,
          );
        await Bun.sleep(retryDelayMS);
        continue;
      }
      let cleanupRetry = false;
      for (const token of forgeTokenListSchema.parse(await listRes.json())) {
        if (token.name !== FORGE_TOKEN_NAME) continue;
        const delRes = await doFetch(`${tokensURL}/${token.id}`, {
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: { authorization, accept: "application/json" },
        }).catch(() => null);
        const delStatus = delRes?.status ?? 0;
        await delRes?.body?.cancel();
        if (delRes && (ok(delStatus) || delStatus === 404)) continue;
        if (delStatus !== 0 && delStatus !== 401 && delStatus < 500)
          throw new Error(`Forgejo token cleanup for ${username} failed (${delStatus})`);
        cleanupRetry = true;
        break;
      }
      if (cleanupRetry) {
        if (Date.now() >= deadline)
          throw new Error(`Forgejo token cleanup for ${username} did not succeed before deadline`);
        await Bun.sleep(retryDelayMS);
        continue;
      }
      clearedExisting = true;
      continue;
    }

    const status = res?.status ?? 0;
    await res?.body?.cancel();
    if (status !== 0 && status !== 401 && status !== 404 && status < 500)
      throw new Error(`Forgejo token mint for ${username} failed (${status})`);
    if (Date.now() >= deadline)
      throw new Error(
        `Forgejo token mint for ${username} did not succeed before deadline (last status ${status})`,
      );
    await Bun.sleep(retryDelayMS);
  }
}

async function startKubernetesInstallation() {
  const bootStart = Date.now();
  const dir = reqEnv("KABIRO_STATE_DIRECTORY");
  const readyFile = process.env["KABIRO_READY_FILE"] || "/tmp/kabiro-ready.json";
  const [ns, sa, release] = [
    reqEnv("KABIRO_NAMESPACE"),
    reqEnv("KABIRO_SERVICE_ACCOUNT"),
    reqEnv("KABIRO_HELM_RELEASE"),
  ];
  const secret = process.env["KABIRO_BOOTSTRAP_SECRET"]?.trim() || "";
  const rawArts =
    process.env["KABIRO_RUNTIME_ARTIFACTS"]?.trim() ||
    (await readFile(resolve("runtime-artifacts.json"), "utf8"));
  const artifacts = runtimeArtifactsSchema.parse(JSON.parse(rawArts));
  const nativeCfg = requireNativeInstallation(process.env, {
    editorPrincipal: `user:system:serviceaccount:${ns}:${sa}`,
    workloadImage: artifacts["runtime-host"],
  });
  requireNativeForgeOrigin(process.env, nativeCfg);
  requireNativeRuntimeArtifact(nativeCfg, artifacts);

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  if ((await realpath(dir)) !== resolve(dir))
    throw new Error("Kabiro state must not be redirected");
  await rm(readyFile, { force: true });

  if (![ns, sa, release, ...(secret ? [secret] : [])].every((v) => K8S_NAME.test(v)))
    throw new Error("Invalid Kubernetes installation identity");
  if (secret) await hydrateSecret(ns, secret, dir);

  const [kabiroURL, internalURL, forgeURL, apiURL, baoAddr] = [
    reqEnv("KABIRO_BASE_URL"),
    reqEnv("KABIRO_INTERNAL_URL"),
    reqEnv("KABIRO_FORGEJO_PUBLIC_URL"),
    reqEnv("KABIRO_FORGEJO_API_URL"),
    reqEnv("KABIRO_OPENBAO_URL"),
  ];
  const idFile = resolve(dir, "kubernetes-installation.json");
  const prevId = await readFile(idFile, "utf8").catch((e: NodeJS.ErrnoException) =>
    e.code === "ENOENT" ? null : Promise.reject(e),
  );
  const nextId = JSON.stringify({
    runtime: "substrate",
    namespace: ns,
    release,
    kabiroURL,
    forgeURL,
  });
  if (prevId === null) await writeFile(idFile, nextId, { mode: 0o600, flag: "wx" });
  else if (prevId !== nextId) {
    if (process.env["KABIRO_ALLOW_DOMAIN_MIGRATION"] !== "1")
      throw new Error("Kubernetes installation identity changed; set allowDomainMigration=true");
    console.warn("Adopting updated installation identity (KABIRO_ALLOW_DOMAIN_MIGRATION=1)");
    await writeFile(idFile, nextId, { mode: 0o600 });
  }

  const runtimeEnv = runtimeArtifactEnvironment(
    artifacts,
    nativeRuntimeArchitecture(nativeCfg.runtime),
  );
  if (process.env["KABIRO_STARTER_IMAGES"])
    runtimeEnv.KABIRO_STARTER_IMAGES = JSON.stringify(requireNativeStarterImages());
  if (!/^[a-z0-9][a-z0-9-]{0,62}-openbao$/.test(new URL(baoAddr).hostname.split(".")[0] ?? ""))
    throw new Error("Invalid OpenBao Service name");

  const serverMod = import("../../apps/kabiro/src/server");
  let persistChain = Promise.resolve();
  const flush = () => {
    if (!secret) return Promise.resolve();
    const next = persistChain.then(() => persistSecret(ns, secret, dir));
    persistChain = next.catch(() => undefined);
    return next;
  };

  const baoInput = {
    directory: resolve(dir, "openbao"),
    address: baoAddr,
    caFile: reqEnv("KABIRO_OPENBAO_CA_FILE"),
  };
  const forgeTask = (async () => {
    const deadline = Date.now() + 180_000;
    const healthUrl = new URL("/api/healthz", apiURL).href;
    while (Date.now() < deadline) {
      const r = await fetch(healthUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      }).catch(() => null);
      await r?.body?.cancel();
      if (r?.ok) break;
      await Bun.sleep(100);
      if (Date.now() >= deadline)
        throw new Error(`Service at ${new URL(apiURL).origin} did not become ready`);
    }
    const cacheFile = resolve(dir, "forgejo-tokens.json");
    const cached = await readFile(cacheFile, "utf8")
      .then((r) => forgeTokenSchema.parse(JSON.parse(r)))
      .catch(() => null);
    if (cached) return cached;
    const bootstrapPassword = reqEnv("KABIRO_FORGEJO_BOOTSTRAP_PASSWORD");
    const mutation = await mintForgeToken(
      apiURL,
      "kabiro-mutation",
      bootstrapPassword,
      ["write:repository", "write:user", "write:package"],
      { deadline },
    );
    const admin = await mintForgeToken(
      apiURL,
      "kabiro-identity-control",
      bootstrapPassword,
      ["all"],
      {
        deadline,
      },
    );
    const parsed = forgeTokenSchema.parse({ version: 2, mutation, admin });
    await writeFile(cacheFile, JSON.stringify(parsed), { mode: 0o600 });
    await flush();
    return parsed;
  })();
  const dbTask = runMigrations();

  console.log("Preparing encrypted secrets and retained data services");
  const [openbao, forgeTokens, { startKabiroServer }] = await Promise.all([
    bootstrapOpenBao({ ...baoInput, onPersist: flush }).then(async (r) => {
      await flush();
      return r;
    }),
    forgeTask,
    serverMod,
    dbTask,
  ]);

  const startupID = crypto.randomUUID();
  Object.assign(process.env, runtimeEnv, {
    KABIRO_OPENBAO_TOKEN_FILE: openbao.tokenFile,
    KABIRO_OPENBAO_MOUNT: "kabiro",
    KABIRO_WIKI_WEBHOOK_URL: internalURL,
    KABIRO_FORGEJO_TOKEN: forgeTokens.mutation,
    KABIRO_FORGEJO_ADMIN_TOKEN: forgeTokens.admin,
    KABIRO_STARTUP_ID: startupID,
    KABIRO_READY_FILE: readyFile,
  });

  const serverHandle = await startKabiroServer();
  let exitCode: number | undefined;
  let failed = false;
  let shutdownDone: Promise<void> | undefined;
  let sealInFlight = false;
  const shutdown = Promise.withResolvers<number>();
  const sealTimer = setInterval(async () => {
    if (exitCode !== undefined || sealInFlight) return;
    sealInFlight = true;
    try {
      if ((await unsealOpenBao(baoInput)) === "unsealed")
        console.log("Detected sealed OpenBao; unsealed automatically");
    } catch (e: unknown) {
      if (exitCode === undefined)
        console.warn(`OpenBao seal check failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      sealInFlight = false;
    }
  }, 30_000);
  sealTimer.unref?.();

  const stop = (code = 0) => {
    if (exitCode === undefined) {
      exitCode = code;
      clearInterval(sealTimer);
      void rm(readyFile, { force: true });
      shutdown.resolve(code);
    }
    shutdownDone ??= serverHandle.close();
    return shutdownDone;
  };
  const onSignal = () => void stop(0);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    await flush();
    if (exitCode === undefined) {
      await writeFile(readyFile, JSON.stringify({ startupID }), { mode: 0o600 });
      console.log(
        `Kabiro Kubernetes installation is ready in ${((Date.now() - bootStart) / 1000).toFixed(1)}s`,
      );
      await shutdown.promise;
    }
  } catch (cause) {
    if (exitCode === undefined) {
      failed = true;
      throw cause;
    }
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await rm(readyFile, { force: true });
    await stop(failed ? 1 : 0);
    if (!failed && exitCode !== undefined) {
      process.exitCode = exitCode;
      process.exit(exitCode);
    }
  }
}

if (import.meta.main) await startKubernetesInstallation();
