import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { runProcess } from "../../scripts/owned-client-process";
import {
  productionBuildEnvironment,
  verificationEnvironment,
} from "../../scripts/testing/test-prerequisites";

type Environment = Record<string, string | undefined>;
type Build = (environment: Environment, signal?: AbortSignal) => Promise<void>;
const root = resolve(import.meta.dirname, "../..");
const theiaFrontendDir = resolve(root, "deploy/theia-ide/browser-app/lib/frontend");

async function ensureStaticTheia(environment: Environment, signal?: AbortSignal) {
  const theiaDir = resolve(root, "deploy/theia-ide");
  try {
    await access(resolve(theiaFrontendDir, "index.html"));
  } catch {
    try {
      await access(resolve(theiaDir, "node_modules"));
    } catch {
      await runProcess(["mise", "exec", "--", "npm", "ci"], {
        cwd: theiaDir,
        env: environment,
        output: "inherit",
        signal,
      });
    }
    await runProcess(["mise", "exec", "--", "npm", "run", "build"], {
      cwd: theiaDir,
      env: environment,
      output: "inherit",
      signal,
    });
    await access(resolve(theiaFrontendDir, "index.html"));
  }
  environment["KABIRO_DEVELOPER_IDE_DIR"] = theiaFrontendDir;
}

async function buildKabiro(environment: Environment, signal?: AbortSignal) {
  await runProcess(["mise", "exec", "--", "bun", "--no-env-file", "run", "build"], {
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
) {
  signal?.throwIfAborted();
  await ensureStaticTheia(environment, signal);
  const inherited = environment["KABIRO_BUILD_DIRECTORY"];
  if (inherited) {
    await requireBuild(inherited);
    signal?.throwIfAborted();
    return async () => {};
  }
  const parent = resolve(root, ".kabiro/test-results/application-builds");
  await mkdir(parent, { recursive: true });
  signal?.throwIfAborted();
  const directory = await mkdtemp(resolve(parent, "browser-ui-"));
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
