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
    const [{ kabiroProcess }, { ownedPostgresServer }] = await Promise.all([
      import("../../test/fixtures/kabiro-process"),
      import("../../test/fixtures/postgres-server"),
    ]);
    signal.throwIfAborted();
    pg = await ownedPostgresServer();
    signal.throwIfAborted();
    const prev = process.env;
    try {
      process.env = { ...env, KABIRO_TEST_POSTGRES: JSON.stringify(pg.identity) };
      owned = await kabiroProcess({ enableLocalRuntime: true });
    } finally {
      process.env = prev;
    }
    disposeChildren = ownClientProcesses(owned.processes, signal);
    signal.throwIfAborted();
    await owned.start();
    signal.throwIfAborted();
    const db = owned.connect();
    const email = `owned-${owned.id}@kabiro.local`;
    try {
      const [admin] = await db.client<
        { id: string }[]
      >`SELECT id FROM auth."user" WHERE email=${email}`;
      if (!admin) throw new Error("Owned browser administrator is unavailable");
      signal.throwIfAborted();
      const pid = crypto.randomUUID();
      const repoURL = owned.forgeRepositoryURL ?? "https://example.invalid/owned-browser.git";
      await db.client`INSERT INTO kabiro.project (id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${pid},'kabiro-starter','kabiro-starter',${repoURL},'main','.kabiro/actor-template.json',${admin.id})`;
      signal.throwIfAborted();
      await db.client`INSERT INTO kabiro.project_membership (project_id,user_id,role,manage_project,updated_by)
        VALUES(${pid},${admin.id},'developer',true,${admin.id})`;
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
      const args = process.argv.slice(2);
      const env = process.env;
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
            signal.throwIfAborted();
            host = await ownedHost(ownedEnv, signal);
            signal.throwIfAborted();
            code = await runPlaywright(
              args,
              {
                ...ownedEnv,
                KABIRO_BROWSER_BASE_URL: host.base,
                DATABASE_URL: host.databaseURL,
                KABIRO_ADMIN_EMAIL: host.email,
                KABIRO_ADMIN_PASSWORD: host.password,
                ...(host.forgeRepositoryURL
                  ? { KABIRO_BROWSER_FORGE_REPO_URL: host.forgeRepositoryURL }
                  : {}),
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
