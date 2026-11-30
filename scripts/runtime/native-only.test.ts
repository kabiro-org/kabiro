import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

test("runtime conformance runs only the explicit official Substrate proofs and exposes no legacy cleanup command", async () => {
  const manifest = await Bun.file("package.json").json();
  expect(manifest.scripts["runtime:conformance"]).toBe(
    "bun run test:native substrate-adapter.native substrate-workspaces.native",
  );
  expect(manifest.scripts["runtime:smoke:down"]).toBeUndefined();
});

test("live native proofs have no private-kernel exec or legacy worker database path", async () => {
  const paths: string[] = [];
  for (const pattern of ["factorybox*.ts", "factorybox/**/*"])
    for await (const path of new Bun.Glob(pattern).scan({
      cwd: "packages/runtime-kubernetes/src",
      onlyFiles: true,
    }))
      paths.push(path);
  expect(paths.filter((path) => !path.includes("/__pycache__/"))).toEqual([]);
});

test("native startup has no cluster metrics-server installation dependency", async () => {
  const upstream = await Bun.file("upstream.json").json();
  expect(upstream.metricsServer).toBeUndefined();
  expect(await Bun.file("scripts/kabiro/metrics-server.ts").exists()).toBe(false);
  expect(await Bun.file("deploy/metrics-server/components.yaml").exists()).toBe(false);
});

test("Greenfield Source exposes no operator rescue for failed disposable fixtures", async () => {
  for (const path of [
    "apps/kabiro/src/workspace/substrate-source-preservation.ts",
    "services/runtime-connector/connector/native_source_preserve_linux.go",
    "services/runtime-connector/connector/native_source_preserve_linux_test.go",
    "services/runtime-connector/workspacefiles/retained_lockfile_linux_test.go",
    "test/integration/substrate-source-preservation.test.ts",
  ])
    expect(await Bun.file(path).exists(), path).toBe(false);
  for (const path of [
    "apps/kabiro/src/workspace/substrate-source.ts",
    "apps/kabiro/src/workspace/source-controller.ts",
    "apps/kabiro/src/server/protocols/internal.ts",
    "services/runtime-connector/cmd/kabiro-runtime-connector/main.go",
    "services/runtime-connector/connector/native_parent_other.go",
    "services/runtime-connector/workspacefiles/bundle_linux.go",
  ])
    expect(await readFile(path, "utf8"), path).not.toMatch(
      /nativePreservation|preservationEndpoint|RunSubstrateSourcePreserve|ExportRetainedLockfileBundle|MaterializeRetainedLockfileBundle|retainedRootLockfile/,
    );
});

test("release tooling exposes no Factorybox upgrade, soak or identity-rewriting restore programme", async () => {
  const manifest = await Bun.file("package.json").json();
  for (const name of ["release:upgrade-test", "release:soak", "restore:rehearsal"])
    expect(manifest.scripts[name], name).toBeUndefined();
  expect(await Bun.file("scripts/kubernetes/restore-check.ts").exists()).toBe(true);
});

test("remaining release implementations do not query retired runtime tables or inspect Factorybox workers", async () => {
  const scanner = new Bun.Transpiler({ loader: "ts" });
  for await (const path of new Bun.Glob("*.ts").scan("scripts/release")) {
    if (path.endsWith(".test.ts")) continue;
    const source = await readFile(`scripts/release/${path}`, "utf8");
    expect(
      /factory\.(factorybox_worker|workspace_source)|factory\.dev\/factorybox-worker/.test(source),
      path,
    ).toBe(false);
    for (const entry of scanner.scanImports(source))
      expect(entry.path, path).not.toMatch(/restore-rehearsal|upgrade-test|\/soak/);
  }
});

test("the Factory application import graph has no legacy execution or Source Pod adapter", async () => {
  const root = resolve(".");
  const packageImports = (
    (await Bun.file(resolve(root, "package.json")).json()) as {
      imports?: Record<string, string>;
    }
  ).imports;
  const resolveSubpathImport = (specifier: string): string | undefined => {
    if (!packageImports) return undefined;
    const exact = packageImports[specifier];
    if (exact) return resolve(root, exact);
    for (const [pattern, target] of Object.entries(packageImports)) {
      const star = pattern.indexOf("*");
      if (star === -1) continue;
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
        const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
        return resolve(root, target.replace("*", wildcard));
      }
    }
    return undefined;
  };
  const pending = [resolve("apps/kabiro/src/server/application.ts")];
  const visited = new Set<string>();
  const scanners = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  while (pending.length) {
    const path = pending.pop();
    if (!path || visited.has(path) || path.endsWith(".json")) continue;
    visited.add(path);
    expect(path).not.toMatch(
      /\/packages\/(?:runtime-kubernetes|runtime-domain)\/src\/(?:factorybox[^/]*|manifest|reserve|source-manifest|source-forward|metrics)\.ts$/,
    );
    const scanner = path.endsWith(".tsx") ? scanners.tsx : scanners.ts;
    for (const entry of scanner.scanImports(await readFile(path, "utf8"))) {
      let base: string;
      if (entry.path.startsWith(".")) base = resolve(dirname(path), entry.path);
      else if (entry.path.startsWith("#")) {
        const mapped = resolveSubpathImport(entry.path);
        if (!mapped) throw Error(`Unresolved subpath import ${entry.path} in ${path}`);
        base = mapped;
      } else continue;
      if (!base.startsWith(`${root}/`)) throw Error("Application import left its repository");
      const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.json`, `${base}/index.ts`];
      let found: string | undefined;
      for (const candidate of candidates)
        if (await Bun.file(candidate).exists()) {
          found = candidate;
          break;
        }
      if (!found) throw Error(`Unresolved application import ${entry.path} in ${path}`);
      pending.push(found);
    }
  }
  expect(visited.has(resolve("apps/kabiro/src/runtime/substrate.ts"))).toBe(true);
  expect(visited.has(resolve("packages/runtime-kubernetes/src/developer-ide.ts"))).toBe(true);
});
