import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const scanner = new Bun.Transpiler({ loader: "ts" });

export function verificationEnvironment(environment: Record<string, string | undefined>) {
  const env = { ...environment };
  for (const k of Object.keys(env))
    if (/^KABIRO_(?:OBJECT_S3_|.*(?:_LIVE$|_PROOF|MODEL.*(?:KEY|TOKEN|BASE_URL)))/.test(k))
      delete env[k];
  return env;
}

export const productionBuildEnvironment = (env: Record<string, string | undefined>) => ({
  ...env,
  NODE_ENV: "production",
});

export async function prepareTestPrerequisites(
  selected: string[],
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const sources = await Promise.all(selected.map((p) => readFile(resolve(root, p), "utf8")));
  signal?.throwIfAborted();
  const imports = sources.flatMap((s) => scanner.scanImports(s).map((i) => i.path));
  const cache = resolve(root, ".kabiro/cache/test-prerequisites");

  if (imports.some((p) => /\/fixtures\/auth-providers$/.test(p))) {
    const { runProcess } = await import("../owned-client-process");
    const mkcert = await runProcess(["mise", "exec", "--", "mkcert", "-CAROOT"], {
      env,
      signal,
      allowFailure: true,
    });
    const caRoot = mkcert.stdout.trim();
    if (mkcert.code !== 0 || !caRoot) throw new Error("Owned OIDC test CA unavailable");
    const cert = await readFile(resolve(caRoot, "rootCA.pem"), "utf8");
    if (!cert.includes("-----BEGIN CERTIFICATE-----") || cert.includes("PRIVATE KEY"))
      throw new Error("Owned test CA must contain public certificates only");
    const prev = env["NODE_EXTRA_CA_CERTS"]
      ? await readFile(env["NODE_EXTRA_CA_CERTS"], "utf8")
      : "";
    if (!prev.includes(cert.trim())) {
      const bundle = `${prev.trimEnd()}\n${cert.trim()}\n`;
      const path = resolve(
        cache,
        `oidc-ca-${new Bun.CryptoHasher("sha256").update(bundle).digest("hex")}.pem`,
      );
      await mkdir(cache, { recursive: true });
      await writeFile(path, bundle, { mode: 0o600 });
      env["NODE_EXTRA_CA_CERTS"] = path;
    }
  }

  if (!selected.some((p) => p.endsWith("/starter-preview-auth.test.ts"))) return;
  await mkdir(cache, { recursive: true });
  const [dir, manifest] = [resolve(root, "templates/starter-app"), resolve(cache, "starter.json")];
  const prev = await readFile(manifest, "utf8")
    .then((v) => JSON.parse(v) as { dependencies: string })
    .catch(() => undefined);
  const hash = new Bun.CryptoHasher("sha256");
  for (const p of ["package-lock.json", "package.json"])
    hash
      .update(p)
      .update("\0")
      .update(await readFile(resolve(dir, p), "utf8"))
      .update("\0");
  const dependencies = hash.digest("hex");
  if (
    prev?.dependencies !== dependencies ||
    !(await Bun.file(resolve(dir, "node_modules/better-auth/package.json")).exists())
  ) {
    console.log("Preparing locked starter dependencies for the selected tests");
    const { runProcess } = await import("../owned-client-process");
    const child = await runProcess(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
      env,
      signal,
      output: "inherit",
      allowFailure: true,
    });
    if (child.code !== 0) throw new Error(`Test prerequisite npm failed in ${dir}`);
  }
  signal?.throwIfAborted();
  await writeFile(manifest, JSON.stringify({ dependencies, build: dependencies }));
}
