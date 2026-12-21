import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { nativeRuntimeArchitecture } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { applyEnv } from "./integration-helpers";
import { ownedTestDatabase, resolveTestPostgres } from "./postgres-server";

export const controlledStarterInput = {
  platform: "linux/arm64",
  images: {
    platform: "linux/arm64",
    development: `registry.example.invalid/controlled-starter-work@sha256:${"a".repeat(64)}`,
    postgres: `registry.example.invalid/controlled-starter-postgres@sha256:${"b".repeat(64)}`,
  },
};

export async function installControlledStarterCatalog(nativeConfiguration: string) {
  const configuration = JSON.parse(await readFile(nativeConfiguration, "utf8"));
  if (configuration.deployment !== "owned-test")
    throw new Error("Controlled Starter images must not be used by a live native installation");
  return applyEnv({
    KABIRO_STARTER_IMAGES: JSON.stringify({
      ...controlledStarterInput.images,
      platform: `linux/${nativeRuntimeArchitecture(configuration.runtime)}`,
    }),
    KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: nativeConfiguration,
  });
}

export async function starterApplication() {
  const id = crypto.randomUUID();
  const directory = resolve(".kabiro/test-results/starters", id);
  const server = await resolveTestPostgres();
  let database: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const logs: Promise<void>[] = [];
  const dispose = async () => {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    await Promise.all(logs);
    await database?.dispose();
    await server.dispose();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    database = await ownedTestDatabase(server.identity, id, "template0");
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
    const launch = (args: string[], extra: Record<string, string>) => {
      const child = Bun.spawn(args, {
        cwd: directory,
        env: { ...env, ...extra },
        stdout: "pipe",
        stderr: "pipe",
      });
      children.push(child);
      return child;
    };
    return {
      directory,
      env,
      async command(args: string[]) {
        const child = launch(args, { NODE_ENV: "production" });
        const [stdout, stderr, status] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (status !== 0) throw new Error(`Starter ${args.join(" ")} failed: ${stdout}\n${stderr}`);
        return stdout;
      },
      spawn(args: string[], extra: Record<string, string>) {
        const child = launch(args, extra);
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
