import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { test as base, expect, type Page } from "@playwright/test";
import { z } from "zod";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { withOwnedResource } from "./integration-helpers";

// Keep native development diagnostics enabled and fail on structural reactivity errors.
const reactivityError =
  /\[(?:STRICT_[A-Z_]+|REACTIVE_WRITE_[A-Z_]+|NO_OWNER_[A-Z_]+|PRIMITIVE_[A-Z_]+|[A-Z_]*CLEANUP[A-Z_]*|REACTIVITY_HALTED|EFFECT_RELAY_TEAR|EFFECT_WRITES_OWN_SOURCE|UNTRACKED_READ_AFTER_AWAIT|UNSTABLE_LIST_IDENTITY)\]/;

function observeBrowserErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (reactivityError.test(message.text())) errors.push(message.text());
  });
  return errors;
}

export const test = base.extend<{ solidDiagnostics: undefined }>({
  solidDiagnostics: [
    async ({ context }, use) => {
      const errors: string[][] = [];
      for (const page of context.pages()) errors.push(observeBrowserErrors(page));
      context.on("page", (page) => errors.push(observeBrowserErrors(page)));
      await use(undefined);
      expect(
        errors.flat(),
        "Structural Solid diagnostics must not be hidden by passing UI assertions",
      ).toEqual([]);
    },
    { auto: true },
  ],
});

/** Project switcher lives in the floating Top Dock on both desktop and narrow viewports. */
export async function openProjectMenu(page: Page) {
  await page.getByRole("button", { name: /open project menu$/i }).click();
}

async function openSettingsNavigation(page: Page) {
  const workspace = page
    .getByRole("region", { name: "Settings", exact: true })
    .and(page.locator(".settings-workspace"));
  const navigation = workspace.getByRole("navigation", { name: "Settings navigation" });
  await expect(workspace).toBeVisible();
  if (!(await navigation.isVisible()))
    await workspace.getByRole("button", { name: /choose settings page$/i }).click();
  await expect(navigation).toBeVisible();
  return navigation;
}

/** Use the desktop sidebar or the small-screen title menu. */
export async function chooseSettingsPage(page: Page, label: string, group?: string) {
  const navigation = await openSettingsNavigation(page);
  const section = group
    ? navigation
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: group, exact: true }) })
    : navigation;
  await section.getByRole("button", { name: label, exact: true }).click();
}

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
export type BrowserHost = z.infer<typeof readiness>;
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
export async function ownedBrowserHost(
  options: {
    environment?: NodeJS.ProcessEnv;
    readinessTimeoutMS?: number;
    cleanupTimeoutMS?: number;
  } = {},
  spawnHost: SpawnHost = spawnProcess,
) {
  const host = spawnHost(
    ["mise", "exec", "--", "bun", "--no-env-file", "test/fixtures/browser-test.ts"],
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

export const browserHostTest = test.extend<{ browserHost: BrowserHost }>({
  browserHost: [
    async ({ browser }, use) => {
      if (!browser.isConnected()) throw new Error("Owned browser is disconnected");
      await withOwnedResource(() => ownedBrowserHost({ readinessTimeoutMS: 110_000 }), use);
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
