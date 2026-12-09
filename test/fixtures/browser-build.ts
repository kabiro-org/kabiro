import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/solid-start/plugin/vite";
import { z } from "zod";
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

const stateSchema = z.object({
  id: z.uuid(),
  postgres: z.object({ owner: z.uuid(), url: z.string() }),
  build: z.object({ directory: z.string().min(1), ownership: z.enum(["owned", "borrowed"]) }),
});

function paths(id: string) {
  z.uuid().parse(id);
  return {
    state: resolve(".kabiro/test-results/browser-runs", id, "state.json"),
    evidence: resolve(".kabiro/test-results/browser-runs", id),
    build: resolve(".kabiro/test-results/application-builds", `browser-${id}`),
  };
}

function parseState(source: string, id: string) {
  const state = stateSchema.parse(JSON.parse(source));
  if (
    state.id !== id ||
    state.build.directory !== resolve(state.build.directory) ||
    (state.build.ownership === "owned" && state.build.directory !== paths(id).build)
  )
    throw new Error("Owned browser run identity mismatch");
  return state;
}

export async function ownedBrowserEnvironment() {
  const id = process.env["KABIRO_BROWSER_RUN_ID"];
  if (!id) throw new Error("Owned browser setup did not run");
  const path = paths(id);
  const state = parseState(await readFile(path.state, "utf8"), id);
  process.env["KABIRO_BUILD_DIRECTORY"] = state.build.directory;
  return {
    ...verificationEnvironment(process.env),
    KABIRO_BUILD_DIRECTORY: state.build.directory,
    KABIRO_TEST_POSTGRES: JSON.stringify(state.postgres),
  };
}

if (import.meta.main) {
  const [command, id] = process.argv.slice(2);
  if (!id || !["setup", "close"].includes(command ?? ""))
    throw new Error("Invalid owned browser command");
  const path = paths(id);
  const cancellation = new AbortController();
  let interrupted: number | undefined;
  const interrupt = (signal: "SIGINT" | "SIGTERM") => {
    interrupted ??= signal === "SIGINT" ? 130 : 143;
    process.exitCode = interrupted;
    if (!cancellation.signal.aborted) cancellation.abort(signal);
  };
  const onInterrupt = () => interrupt("SIGINT");
  const onTerminate = () => interrupt("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    const { ownedPostgresServer, closeOwnedPostgresServer } = await import("./postgres-server");
    if (command === "setup") {
      await mkdir(dirname(path.evidence), { recursive: true });
      cancellation.signal.throwIfAborted();
      await mkdir(path.evidence);
      // A borrowed build does not claim this name, but a pre-existing artifact
      // still refuses reuse of the run ID before PostgreSQL is admitted.
      if (
        await lstat(path.build)
          .then(() => true)
          .catch((cause: NodeJS.ErrnoException) => {
            if (cause.code !== "ENOENT") throw cause;
            return false;
          })
      )
        throw Object.assign(new Error(`EEXIST: browser build already exists: ${path.build}`), {
          code: "EEXIST",
        });
      const environment = verificationEnvironment(process.env);
      const ownership = environment["KABIRO_BUILD_DIRECTORY"] ? "borrowed" : "owned";
      let disposeBuild: (() => Promise<void>) | undefined;
      let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
      try {
        disposeBuild = await prepareBrowserBuild(
          environment,
          async (env, signal) => {
            const build = await runProcess(
              [process.execPath, "--no-env-file", "run", "kabiro:build"],
              {
                env,
                signal,
                allowFailure: true,
              },
            );
            await writeFile(resolve(path.evidence, "build.log"), build.stdout + build.stderr);
            if (build.code !== 0) throw new Error("Owned browser build failed");
          },
          cancellation.signal,
          path.build,
        );
        cancellation.signal.throwIfAborted();
        postgres = await ownedPostgresServer();
        await writeFile(
          path.state,
          JSON.stringify({
            id,
            postgres: postgres.identity,
            build: { directory: resolve(environment["KABIRO_BUILD_DIRECTORY"] ?? ""), ownership },
          }),
          {
            flag: "wx",
          },
        );
        cancellation.signal.throwIfAborted();
      } catch (cause) {
        // Retain the state and build when PostgreSQL cleanup is unconfirmed.
        await postgres?.dispose();
        await disposeBuild?.();
        await rm(path.state, { force: true });
        throw cause;
      }
    } else {
      const state = await readFile(path.state, "utf8").catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined;
        throw cause;
      });
      if (state) {
        const parsed = parseState(state, id);
        await closeOwnedPostgresServer(parsed.postgres);
        if (parsed.build.ownership === "owned")
          await rm(parsed.build.directory, { recursive: true, force: true });
        await rm(path.state);
      }
    }
  } catch (cause) {
    if (!cancellation.signal.aborted || cause !== cancellation.signal.reason) throw cause;
  } finally {
    if (interrupted !== undefined) process.exitCode = interrupted;
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}
