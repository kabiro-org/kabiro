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

async function fingerprint(dir: string, paths: string[]) {
  const files = await Promise.all(
    [...paths].sort().map(async (p) => [p, await readFile(resolve(dir, p), "utf8")] as const),
  );
  const hash = new Bun.CryptoHasher("sha256");
  for (const [p, content] of files) hash.update(p).update("\0").update(content).update("\0");
  return hash.digest("hex");
}

async function runCmd(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
) {
  const { runProcess } = await import("../owned-client-process");
  const child = await runProcess(args, { cwd, env, signal, output: "inherit", allowFailure: true });
  if (child.code !== 0) throw new Error(`Test prerequisite ${args[0]} failed in ${cwd}`);
}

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

  const targets = [
    ...(imports.some((p) =>
      /(?:\/deploy\/theia-ide|\.\.)\/(?:node_modules\/|kabiro-ide-extension\/lib\/)/.test(p),
    )
      ? [{ name: "theia", dir: "deploy/theia-ide", probe: "node_modules/@theia/core/package.json" }]
      : []),
    ...(selected.some((p) => p.endsWith("/starter-preview-auth.test.ts"))
      ? [
          {
            name: "starter",
            dir: "templates/starter-app",
            probe: "node_modules/better-auth/package.json",
          },
        ]
      : []),
  ];
  if (!targets.length) return;
  await mkdir(cache, { recursive: true });

  for (const t of targets) {
    signal?.throwIfAborted();
    const dir = resolve(root, t.dir);
    const manifest = resolve(cache, `${t.name}.json`);
    const prev = await readFile(manifest, "utf8")
      .then((v) => JSON.parse(v) as { dependencies: string; build: string })
      .catch(() => undefined);
    const manifests = [
      "package.json",
      "package-lock.json",
      ...(t.name === "theia"
        ? ["browser-app/package.json", "kabiro-ide-extension/package.json"]
        : []),
    ];
    const dependencies = await fingerprint(dir, manifests);
    const installed =
      prev?.dependencies === dependencies && (await Bun.file(resolve(dir, t.probe)).exists());
    if (!installed) {
      console.log(`Preparing locked ${t.name} dependencies for the selected tests`);
      await runCmd(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir, env, signal);
    }
    let build = dependencies;
    if (t.name === "theia") {
      const extSrc: string[] = [];
      for await (const p of new Bun.Glob("kabiro-ide-extension/src/**/*").scan({
        cwd: dir,
        onlyFiles: true,
      }))
        extSrc.push(p);
      build = await fingerprint(dir, [
        ...manifests,
        "kabiro-ide-extension/tsconfig.json",
        ...extSrc,
      ]);
      const built = await Bun.file(
        resolve(dir, "kabiro-ide-extension/lib/browser/kabiro-workspace-files.js"),
      ).exists();
      if (!installed || prev?.build !== build || !built) {
        console.log("Compiling the pinned Kabiro editor adapter for its tests");
        await runCmd(
          ["npm", "run", "build", "--workspace", "kabiro-ide-extension"],
          dir,
          env,
          signal,
        );
      }
    }
    signal?.throwIfAborted();
    await writeFile(manifest, JSON.stringify({ dependencies, build }));
  }
}
