import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { test as browserTest } from "./browser-test";

const readiness = z.object({ fixtureBase: z.url(), id: z.uuid(), databaseURL: z.string() });
const hostPhase = z.enum([
  "postgres-starting",
  "postgres-ready",
  "kabiro-preparing",
  "kabiro-prepared",
  "application-starting",
  "application-ready",
  "cleanup-starting",
  "cleanup-complete",
]);
type BrowserHost = z.infer<typeof readiness>;
type SpawnHost = (
  command: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => ReturnType<typeof spawnProcess>;

function spawnProcess(command: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const [executable, ...args] = command;
  if (!executable) throw new Error("Owned browser host command is empty");
  return spawn(executable, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
}

async function bounded<T>(promise: Promise<T>, milliseconds: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Each call owns one host. The host owns its fresh database and application. */
async function ownedBrowserHost(
  options: {
    environment?: NodeJS.ProcessEnv;
    readinessTimeoutMS?: number;
    cleanupTimeoutMS?: number;
  } = {},
  spawnHost: SpawnHost = spawnProcess,
) {
  const host = spawnHost(
    ["mise", "exec", "--", "bun", "--no-env-file", "test/fixtures/browser-host.ts"],
    {
      cwd: resolve(import.meta.dirname, "../.."),
      env: verificationEnvironment(options.environment ?? process.env),
    },
  );
  const ready = Promise.withResolvers<BrowserHost>();
  const stopped = new Promise<number | null>((complete) => host.once("close", complete));
  host.once("error", () => ready.reject(new Error("Owned browser host could not start")));
  host.once("exit", (code, signal) =>
    ready.reject(new Error(`Owned browser host exited before readiness: ${code ?? signal}`)),
  );
  // Publish only validated identity and fixed phase timings, never raw provider/auth
  // diagnostics or parse errors. Timings identify a stalled owned startup stage.
  host.stderr.resume();
  const lines = createInterface({ input: host.stdout });
  lines.on("line", (line) => {
    const phase = /^Owned (?:Skill|browser) host phase: ([a-z-]+) (\d+)ms$/.exec(line);
    if (phase && hostPhase.safeParse(phase[1]).success)
      console.info(`Owned browser host phase: ${phase[1]} ${Number(phase[2])}ms`);
    if (!line.startsWith('{"fixtureBase"')) return;
    try {
      ready.resolve(readiness.parse(JSON.parse(line)));
    } catch {
      ready.reject(new Error("Owned browser host sent invalid readiness"));
    }
  });
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      try {
        if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
        let code: number | null;
        try {
          code = await bounded(
            stopped,
            options.cleanupTimeoutMS ?? 60_000,
            "Owned browser host resource cleanup unconfirmed",
          );
        } catch (cause) {
          // Stop only our local child. A forced exit never confirms resource cleanup.
          if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
          await stopped;
          throw cause;
        }
        if (code !== 0)
          throw new Error(`Owned browser host resource cleanup failed: ${code ?? host.signalCode}`);
      } finally {
        lines.close();
      }
    })());
  try {
    const fixture = await bounded(
      ready.promise,
      options.readinessTimeoutMS ?? 60_000,
      "Owned browser host readiness timed out",
    );
    console.info(`Owned browser host: ${fixture.id}`);
    return { ...fixture, dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

export const test = browserTest.extend<{ browserHost: BrowserHost }>({
  browserHost: [
    async ({ browser }, use) => {
      if (!browser.isConnected()) throw new Error("Owned browser is disconnected");
      const fixture = await ownedBrowserHost({ readinessTimeoutMS: 110_000 });
      try {
        await use(fixture);
      } finally {
        // Independent of context/database cleanup, including a rejected test body.
        await fixture.dispose();
      }
    },
    { timeout: 120_000 },
  ],
});

if (import.meta.main) {
  const [{ kabiroProcess }, { ownedPostgresServer }] = await Promise.all([
    import("./kabiro-process"),
    import("./postgres-server"),
  ]);
  const started = performance.now();
  const phase = (name: string) =>
    console.info(`Owned browser host phase: ${name} ${Math.round(performance.now() - started)}ms`);
  const shutdown = Promise.withResolvers<void>();
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      stopping = true;
      shutdown.resolve();
    });
  phase("postgres-starting");
  const previous = process.env["KABIRO_TEST_POSTGRES"];
  let postgres: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
  let fixture: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
  try {
    postgres = previous ? undefined : await ownedPostgresServer();
    phase("postgres-ready");
    if (postgres) process.env["KABIRO_TEST_POSTGRES"] = JSON.stringify(postgres.identity);
    if (!stopping) {
      phase("kabiro-preparing");
      fixture = await kabiroProcess();
      phase("kabiro-prepared");
    }
    if (fixture && !stopping) {
      phase("application-starting");
      await fixture.start();
      phase("application-ready");
      if (!stopping)
        console.log(
          JSON.stringify({
            fixtureBase: fixture.base,
            id: fixture.id,
            databaseURL: fixture.databaseURL,
          }),
        );
      await shutdown.promise;
    }
  } finally {
    phase("cleanup-starting");
    try {
      await fixture?.dispose();
    } finally {
      await postgres?.dispose();
      if (previous === undefined) delete process.env["KABIRO_TEST_POSTGRES"];
      else process.env["KABIRO_TEST_POSTGRES"] = previous;
    }
    phase("cleanup-complete");
  }
}
