import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/solid-start/plugin/vite";
import { runProcess } from "../../scripts/owned-client-process";
import {
  productionBuildEnvironment,
  verificationEnvironment,
} from "../../scripts/testing/test-prerequisites";

type Environment = Record<string, string | undefined>;
type Build = (environment: Environment, signal?: AbortSignal) => Promise<void>;
const root = resolve(import.meta.dirname, "../..");

async function buildKabiro(environment: Environment, signal?: AbortSignal) {
  await runProcess(["mise", "exec", "--", "bun", "--no-env-file", "run", "kabiro:build"], {
    cwd: root,
    env: environment,
    output: "inherit",
    signal,
  });
}

async function requireBuild(directory: string) {
  await access(resolve(directory, "server/entry.js"));
  await access(resolve(directory, "client/assets"));
}

export async function prepareBrowserBuild(
  environment: Environment,
  build: Build = buildKabiro,
  signal?: AbortSignal,
  ownedDirectory?: string,
) {
  signal?.throwIfAborted();
  const inherited = environment["KABIRO_BUILD_DIRECTORY"];
  if (inherited) {
    await requireBuild(inherited);
    signal?.throwIfAborted();
    return async () => {};
  }
  const parent = resolve(root, ".kabiro/test-results/application-builds");
  await mkdir(parent, { recursive: true });
  signal?.throwIfAborted();
  const directory = ownedDirectory
    ? await mkdir(ownedDirectory).then(() => ownedDirectory)
    : await mkdtemp(resolve(parent, "browser-ui-"));
  environment["KABIRO_BUILD_DIRECTORY"] = directory;
  const dispose = async () => {
    if (environment["KABIRO_BUILD_DIRECTORY"] === directory)
      delete environment["KABIRO_BUILD_DIRECTORY"];
    await rm(directory, { recursive: true, force: true });
  };
  try {
    signal?.throwIfAborted();
    await build(productionBuildEnvironment(verificationEnvironment(environment)), signal);
    signal?.throwIfAborted();
    await requireBuild(directory);
    signal?.throwIfAborted();
    return dispose;
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

export default async function setup() {
  return prepareBrowserBuild(process.env);
}

// Component fixtures compile the same Start functions as the application.
// Their explicit .html entry still owns the rendered component under test.
// Builds select that page in the client environment, not Start's document entry.
export function kabiroFixtureStart(entry?: string) {
  return [
    tailwindcss(),
    tanstackStart({
      srcDirectory: "../../apps/kabiro/src",
      server: { entry: "./start-server.ts" },
      serverFns: { base: "/_server" },
      vite: { installDevServerMiddleware: false },
    }),
    {
      name: "kabiro-owned-component-pages",
      enforce: "post" as const,
      config() {
        return { appType: "mpa" as const };
      },
      configEnvironment(name: string) {
        if (entry && name === "client") return { build: { rolldownOptions: { input: entry } } };
        return undefined;
      },
    },
  ];
}
