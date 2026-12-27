import { ownClientProcesses, runProcess, withSignalCancellation } from "../owned-client-process";
import { verificationEnvironment } from "./test-prerequisites";

type Env = Record<string, string | undefined>;
const sigCode = (s: AbortSignal) =>
  s.reason === "SIGINT" ? 130 : s.reason === "SIGTERM" ? 143 : 1;
const runPlaywright = async (args: string[], env: Env, signal: AbortSignal) =>
  (
    await runProcess(
      [process.execPath, "--no-env-file", "node_modules/@playwright/test/cli.js", "test", ...args],
      { env, signal, output: "inherit", allowFailure: true },
    )
  ).code;

async function ownedHost(env: Env, signal: AbortSignal) {
  let pg:
    | Awaited<ReturnType<typeof import("../../test/fixtures/postgres-server").ownedPostgresServer>>
    | undefined;
  let owned:
    | Awaited<ReturnType<typeof import("../../test/fixtures/kabiro-process").kabiroProcess>>
    | undefined;
  let disposeChildren: (() => Promise<void>) | undefined;
  const dispose = async () => {
    await disposeChildren?.();
    try {
      await owned?.dispose();
    } finally {
      await pg?.dispose();
    }
  };
  try {
    signal.throwIfAborted();
    const [{ kabiroProcess }, { ownedPostgresServer }, { seedProjectGraph, withEnv }] =
      await Promise.all([
        import("../../test/fixtures/kabiro-process"),
        import("../../test/fixtures/postgres-server"),
        import("../../test/fixtures/integration-helpers"),
      ]);
    pg = await ownedPostgresServer();
    signal.throwIfAborted();
    owned = await withEnv({ ...env, KABIRO_TEST_POSTGRES: JSON.stringify(pg.identity) }, () =>
      kabiroProcess({ enableLocalRuntime: true }),
    );
    disposeChildren = ownClientProcesses(owned.processes, signal);
    await owned.start();
    const db = owned.connect();
    const email = `owned-${owned.id}@kabiro.local`;
    try {
      const [admin] = await db.client<
        { id: string }[]
      >`SELECT id FROM auth."user" WHERE email=${email}`;
      if (!admin) throw new Error("Owned browser administrator is unavailable");
      await seedProjectGraph(db.client, {
        existingUserId: admin.id,
        projectSlug: "kabiro-starter",
        projectName: "kabiro-starter",
        repositoryUrl: owned.forgeRepositoryURL ?? "https://example.invalid/owned-browser.git",
      });
    } finally {
      await db.client.end({ timeout: 2 });
    }
    signal.throwIfAborted();
    console.info(`Owned browser Kabiro: ${owned.id}`);
    return {
      base: owned.base,
      databaseURL: owned.databaseURL,
      forgeRepositoryURL: owned.forgeRepositoryURL,
      email,
      password: "owned-process-password-not-a-secret",
      dispose,
    };
  } catch (e) {
    await dispose();
    throw e;
  }
}

if (import.meta.main) {
  await withSignalCancellation(
    async (signal) => {
      const [args, env] = [process.argv.slice(2), process.env];
      const needsHost =
        !env["KABIRO_BROWSER_BASE_URL"] &&
        !args.some((a) => ["--list", "--help", "-h"].includes(a));
      let code: number;
      try {
        if (!needsHost) {
          code = await runPlaywright(args, env, signal);
        } else {
          const ownedEnv = verificationEnvironment(env);
          delete ownedEnv["KABIRO_TEST_POSTGRES"];
          const { prepareBrowserBuild } = await import("../../test/fixtures/browser-build");
          let disposeBuild: (() => Promise<void>) | undefined;
          let host: Awaited<ReturnType<typeof ownedHost>> | undefined;
          try {
            disposeBuild = await prepareBrowserBuild(ownedEnv, undefined, signal);
            host = await ownedHost(ownedEnv, signal);
            code = await runPlaywright(
              args,
              {
                ...ownedEnv,
                KABIRO_BROWSER_BASE_URL: host.base,
                DATABASE_URL: host.databaseURL,
                KABIRO_ADMIN_EMAIL: host.email,
                KABIRO_ADMIN_PASSWORD: host.password,
                ...(host.forgeRepositoryURL && {
                  KABIRO_BROWSER_FORGE_REPO_URL: host.forgeRepositoryURL,
                }),
              },
              signal,
            );
          } finally {
            try {
              await host?.dispose();
            } finally {
              await disposeBuild?.();
            }
          }
        }
      } catch (e) {
        if (!signal.aborted || e !== signal.reason) throw e;
        code = sigCode(signal);
      }
      process.exitCode = signal.aborted ? sigCode(signal) : code;
    },
    (e) => console.error(e),
  );
}
