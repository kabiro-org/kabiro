import { readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { runMigrations } from "#db/migrate";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import {
  applyActorEdgeConfiguration,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { nativeRuntimeArchitecture } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { nativeStarterImages } from "../../apps/kabiro/src/platform/setup/starter";
import {
  type RuntimeArtifacts,
  runtimeArtifactEnvironment,
  runtimeArtifactsSchema,
} from "../kabiro/artifacts";
import { bootstrapOpenBao, unsealOpenBao } from "../kabiro/openbao-bootstrap";
import { inClusterKubernetesRequest } from "./kubernetes-api";

type Env = Record<string, string | undefined>;

function requireNativeInstallation(
  env: Env = process.env,
  expected?: { editorPrincipal?: string; workloadImage?: string },
) {
  const file = env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!file) throw new Error("Kabiro startup requires KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const cfg = substrateInstallationConfiguration(
    applyActorEdgeConfiguration(
      {
        ...(expected?.workloadImage && { workloadImage: expected.workloadImage }),
        ...(expected?.editorPrincipal && { editorPrincipal: expected.editorPrincipal }),
        ...raw,
      },
      env,
    ),
  );
  nativeRuntimeArchitecture(cfg.runtime);
  if (expected?.editorPrincipal && cfg.editorPrincipal !== expected.editorPrincipal)
    throw new Error("Substrate Editor identity differs from this Kabiro ServiceAccount");
  return cfg;
}

function requireNativeForgeOrigin(env: Env) {
  const origin = env["KABIRO_FORGEJO_PUBLIC_URL"];
  if (!origin) throw new Error("Native installation requires the Forge HTTPS origin");
  return new URL(substrateRepositoryCloneURL(new URL("/kabiro/bootstrap.git", origin).href, env))
    .origin;
}

function requireNativeRuntimeArtifact(
  cfg: ReturnType<typeof requireNativeInstallation>,
  artifacts: RuntimeArtifacts,
) {
  if (cfg.workloadImage !== artifacts["runtime-host"])
    throw new Error(
      "Substrate workloadImage differs from the exact Actor image in this Kabiro artifact generation",
    );
}

function requireNativeStarterImages(env: Env = process.env) {
  const cfg = requireNativeInstallation(env);
  try {
    const catalog = env["KABIRO_STARTER_IMAGES"]
      ? JSON.parse(env["KABIRO_STARTER_IMAGES"])
      : undefined;
    return nativeStarterImages(`linux/${nativeRuntimeArchitecture(cfg.runtime)}`, catalog);
  } catch (e) {
    if (e instanceof SyntaxError)
      throw new Error("KABIRO_STARTER_IMAGES must contain the published native image catalog");
    throw e;
  }
}

const [K8S_NAME, BAO_PREFIX, FORGE_TOKEN_NAME] = [
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  "openbao__",
  "kabiro-kubernetes-v2",
];
const ok = (s: number) => s >= 200 && s < 300;
const secretPath = (ns: string, name: string) =>
  `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(name)}`;
const reqEnv = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Configure ${name} before Kubernetes startup`);
  return v;
};

async function hydrateSecret(ns: string, name: string, dir: string) {
  const res = await inClusterKubernetesRequest("GET", secretPath(ns, name));
  if (res.status === 404) return;
  if (!ok(res.status)) throw new Error(`Bootstrap state Secret lookup failed (${res.status})`);
  const entries = Object.entries(
    z.object({ data: z.record(z.string(), z.string()).optional() }).parse(JSON.parse(res.body))
      .data ?? {},
  );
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
  const patch = (op: "replace" | "add") =>
    inClusterKubernetesRequest(
      "PATCH",
      secretPath(ns, name),
      [{ op, path: "/data", value: data }],
      { contentType: "application/json-patch+json" },
    );
  let res = await patch("replace");
  if (res.status === 422) res = await patch("add");
  if (!ok(res.status)) throw new Error(`Bootstrap state Secret update failed (${res.status})`);
}

const tok = z.string().regex(/^[a-zA-Z0-9_-]{20,256}$/);
const forgeTokenSchema = z.object({ version: z.literal(2), mutation: tok, admin: tok });
const forgeTokenResp = z.object({ sha1: tok });
const forgeTokenList = z.array(z.object({ id: z.number().int(), name: z.string() }));

export async function mintForgeToken(
  apiURL: string,
  username: string,
  password: string,
  scopes: readonly string[],
  opts: { deadline?: number; retryDelayMS?: number; fetchImpl?: typeof fetch } = {},
) {
  const tokensURL = new URL(
    `users/${encodeURIComponent(username)}/tokens`,
    apiURL.endsWith("/") ? apiURL : `${apiURL}/`,
  ).href;
  const headers = {
    authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    accept: "application/json",
  };
  const [doFetch, deadline, delay] = [
    opts.fetchImpl ?? fetch,
    opts.deadline ?? Date.now() + 180_000,
    opts.retryDelayMS ?? 500,
  ];
  const req = (method: string, url: string, body?: unknown) =>
    doFetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => null);
  const checkRetry = async (status: number, label: string, allow404 = true) => {
    if (status !== 0 && status !== 401 && (!allow404 || status !== 404) && status < 500)
      throw new Error(`Forgejo token ${label} for ${username} failed (${status})`);
    if (Date.now() >= deadline)
      throw new Error(
        `Forgejo token ${label} for ${username} did not succeed before deadline (last status ${status})`,
      );
    await Bun.sleep(delay);
  };

  for (let cleared = false; ; ) {
    const res = await req("POST", tokensURL, { name: FORGE_TOKEN_NAME, scopes });
    if (res && ok(res.status)) return forgeTokenResp.parse(await res.json()).sha1;
    if ((res?.status === 400 || res?.status === 422) && !cleared) {
      await res.body?.cancel();
      const listRes = await req("GET", tokensURL);
      if (!listRes || !ok(listRes.status)) {
        await listRes?.body?.cancel();
        await checkRetry(listRes?.status ?? 0, "lookup");
        continue;
      }
      let retry = false;
      for (const t of forgeTokenList.parse(await listRes.json())) {
        if (t.name !== FORGE_TOKEN_NAME) continue;
        const del = await req("DELETE", `${tokensURL}/${t.id}`);
        const s = del?.status ?? 0;
        await del?.body?.cancel();
        if (del && (ok(s) || s === 404)) continue;
        await checkRetry(s, "cleanup", false);
        retry = true;
        break;
      }
      if (!retry) cleared = true;
      continue;
    }
    await res?.body?.cancel();
    await checkRetry(res?.status ?? 0, "mint");
  }
}

async function startKubernetesInstallation() {
  const bootStart = Date.now();
  const [dir, ns, sa, release, kabiroURL, internalURL, forgeURL, apiURL, baoAddr] = [
    "KABIRO_STATE_DIRECTORY",
    "KABIRO_NAMESPACE",
    "KABIRO_SERVICE_ACCOUNT",
    "KABIRO_HELM_RELEASE",
    "KABIRO_BASE_URL",
    "KABIRO_INTERNAL_URL",
    "KABIRO_FORGEJO_PUBLIC_URL",
    "KABIRO_FORGEJO_API_URL",
    "KABIRO_OPENBAO_URL",
  ].map(reqEnv) as [string, string, string, string, string, string, string, string, string];
  const readyFile = process.env["KABIRO_READY_FILE"] || "/tmp/kabiro-ready.json";
  const secret = process.env["KABIRO_BOOTSTRAP_SECRET"]?.trim() || "";
  const artifacts = runtimeArtifactsSchema.parse(
    JSON.parse(
      process.env["KABIRO_RUNTIME_ARTIFACTS"]?.trim() ||
        (await readFile(resolve("runtime-artifacts.json"), "utf8")),
    ),
  );
  const nativeCfg = requireNativeInstallation(process.env, {
    editorPrincipal: `user:system:serviceaccount:${ns}:${sa}`,
    workloadImage: artifacts["runtime-host"],
  });
  requireNativeForgeOrigin(process.env);
  requireNativeRuntimeArtifact(nativeCfg, artifacts);

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  if ((await realpath(dir)) !== resolve(dir))
    throw new Error("Kabiro state must not be redirected");
  await rm(readyFile, { force: true });
  if (![ns, sa, release, ...(secret ? [secret] : [])].every((v) => K8S_NAME.test(v)))
    throw new Error("Invalid Kubernetes installation identity");
  if (secret) await hydrateSecret(ns, secret, dir);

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
    for (const healthUrl = new URL("/api/healthz", apiURL).href; Date.now() < deadline; ) {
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
    const pw = reqEnv("KABIRO_FORGEJO_BOOTSTRAP_PASSWORD");
    const [mutation, admin] = [
      await mintForgeToken(
        apiURL,
        "kabiro-mutation",
        pw,
        ["write:repository", "write:user", "write:package"],
        { deadline },
      ),
      await mintForgeToken(apiURL, "kabiro-identity-control", pw, ["all"], { deadline }),
    ];
    const parsed = forgeTokenSchema.parse({ version: 2, mutation, admin });
    await writeFile(cacheFile, JSON.stringify(parsed), { mode: 0o600 });
    await flush();
    return parsed;
  })();

  console.log("Preparing encrypted secrets and retained data services");
  const [openbao, forgeTokens, { startKabiroServer }] = await Promise.all([
    bootstrapOpenBao({ ...baoInput, onPersist: flush }).then(async (r) => {
      await flush();
      return r;
    }),
    forgeTask,
    serverMod,
    runMigrations(),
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
  let [exitCode, failed, sealInFlight] = [undefined as number | undefined, false, false];
  let shutdownDone: Promise<void> | undefined;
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

if (import.meta.main) {
  if (process.argv.includes("--convert-docx")) {
    const { runDocxCLI } = await import("../../apps/kabiro/src/planning/attachments/conversion");
    await runDocxCLI();
  } else await startKubernetesInstallation();
}
