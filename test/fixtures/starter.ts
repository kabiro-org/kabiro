import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { ownedPostgresServer, ownedTestDatabase } from "./postgres-server";

// Controlled source/controller tests only. These references are not published
// images, and must never be supplied to a live native runtime.
export const controlledStarterInput = {
  platform: "linux/arm64",
  images: {
    platform: "linux/arm64",
    development: `registry.example.invalid/controlled-starter-work@sha256:${"a".repeat(64)}`,
    postgres: `registry.example.invalid/controlled-starter-postgres@sha256:${"b".repeat(64)}`,
  },
};

// Direct controller tests run in this process, not the owned Kabiro child.
// Install only this test's catalog/selection, then restore both exact old values.
export async function installControlledStarterCatalog(nativeConfiguration: string) {
  const configuration = JSON.parse(await readFile(nativeConfiguration, "utf8"));
  if (configuration.deployment !== "owned-test")
    throw new Error("Controlled Starter images must not be used by a live native installation");
  const platform = `linux/${nativeRuntimeArchitecture(configuration.runtime)}`;
  const catalogKey = "KABIRO_STARTER_IMAGES";
  const configurationKey = "KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION";
  const previous = [process.env[catalogKey], process.env[configurationKey]];
  process.env[catalogKey] = JSON.stringify({ ...controlledStarterInput.images, platform });
  process.env[configurationKey] = nativeConfiguration;
  return () => {
    for (const [index, key] of [catalogKey, configurationKey].entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// A fresh authored checkout, build output and database for every proof.
// No retained Kabiro process, repository, user or runtime is touched.
export async function starterApplication() {
  const id = crypto.randomUUID();
  const directory = resolve(".kabiro/test-results/starters", id);
  const identity = process.env["KABIRO_TEST_POSTGRES"];
  const server = identity ? undefined : await ownedPostgresServer();
  const postgres = identity ? JSON.parse(identity) : server?.identity;
  let database: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const logs: Promise<void>[] = [];
  async function dispose() {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    await Promise.all(logs);
    await database?.dispose();
    await server?.dispose();
  }
  try {
    if (!postgres) throw new Error("Owned Starter PostgreSQL identity is missing");
    database = await ownedTestDatabase(postgres, id, false, "template0");
    const env = {
      ...process.env,
      DATABASE_URL: database.url,
      BETTER_AUTH_SECRET: `owned-starter-${id}`,
      NODE_ENV: "development",
    };
    for (const file of await starterFiles(controlledStarterInput)) {
      const path = resolve(directory, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
    }
    await symlink(
      resolve("templates/starter-app/node_modules"),
      resolve(directory, "node_modules"),
    );
    return {
      directory,
      env,
      async command(args: string[]) {
        const child = Bun.spawn(args, {
          cwd: directory,
          env: { ...env, NODE_ENV: "production" },
          stdout: "pipe",
          stderr: "pipe",
        });
        children.push(child);
        const [stdout, stderr, status] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (status !== 0) throw new Error(`Starter ${args.join(" ")} failed: ${stdout}\n${stderr}`);
        return stdout;
      },
      spawn(args: string[], extra: Record<string, string>) {
        const child = Bun.spawn(args, {
          cwd: directory,
          env: { ...env, ...extra },
          stdout: "pipe",
          stderr: "pipe",
        });
        children.push(child);
        for (const [name, stream] of [
          ["stdout", child.stdout],
          ["stderr", child.stderr],
        ] as const)
          logs.push(
            new Response(stream)
              .text()
              .then((body) =>
                writeFile(resolve(directory, `server-${children.length}-${name}.log`), body),
              ),
          );
        return child;
      },
      async sessionPath() {
        return (
          await this.command([
            "node",
            "--input-type=module",
            "-e",
            'const { sessionFunctionPath } = await import("./test/session.ts"); console.log(await sessionFunctionPath());',
          ])
        ).trim();
      },
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
