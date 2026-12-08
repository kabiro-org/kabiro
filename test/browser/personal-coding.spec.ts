import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import type { PersonalCodingView } from "../../apps/kabiro/src/coding/workspace/contracts";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import {
  browserBootstrap,
  compiledKabiroEndpoint,
  kabiroFunctionMatcher,
  mockKabiroFunctions,
} from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

type IntervalProbeWindow = Window & {
  __trackCodingIntervals?: boolean;
  __codingIntervalCount?: number;
};

let database: ReturnType<typeof createDatabase> | undefined;
let userID = "";
const createdProjects: string[] = [];

async function addProject(name: string, slug: string) {
  if (!database) throw new Error("Database not initialized");
  const id = crypto.randomUUID();
  createdProjects.push(id);
  await database.client`
    INSERT INTO kabiro.project(
      id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
    ) VALUES (
      ${id}, ${`${slug}-${id.slice(0, 8)}`}, ${name},
      'https://example.invalid/personal-coding.git', 'main', '.kabiro/actor-template.json',
      ${userID}, 'seaport-at-sunrise'
    )
  `;
  return id;
}

async function interceptFunctions(
  page: Page,
  functionNames: readonly string[],
  services: Partial<KabiroServices>,
) {
  const matchers = await Promise.all(functionNames.map((name) => kabiroFunctionMatcher(name)));
  let cachedOrigin = "";
  let cachedEndpoint: ((request: Request) => Promise<Response>) | undefined;
  await page.route("**/_server/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (!matchers.some((match) => match(url))) return route.fallback();
    if (!cachedEndpoint || cachedOrigin !== url.origin) {
      cachedOrigin = url.origin;
      cachedEndpoint = await compiledKabiroEndpoint({
        origin: url.origin,
        services: services as KabiroServices,
        session: async () => ({
          user: { id: "owned-browser-fixture" },
          session: { id: "owned-browser-session" },
        }),
        maintenance: async () => false,
        requireFresh: async () => {},
      });
    }
    const headers = new Headers(req.headers());
    headers.delete("x-single-flight");
    const body = req.postDataBuffer();
    const response = await cachedEndpoint(
      new Request(url, {
        method: req.method(),
        headers,
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.setInterval.bind(window);
    const probe = window as IntervalProbeWindow;
    probe.__trackCodingIntervals = false;
    probe.__codingIntervalCount = 0;
    window.setInterval = ((...args: Parameters<typeof window.setInterval>) => {
      if (probe.__trackCodingIntervals) {
        probe.__codingIntervalCount = (probe.__codingIntervalCount ?? 0) + 1;
      }
      return original(...args);
    }) as typeof window.setInterval;
  });
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async ({ page }) => {
  await page.close();
  try {
    for (const projectID of createdProjects.splice(0)) {
      await deleteKabiroProject(projectID, database);
    }
  } finally {
    await database?.client.end();
    database = undefined;
  }
});

test("Personal Coding panel supports hydrated sessions, Plan/Build toggle, inline diff, Undo/Ship, and SSE push refresh without polling", async ({
  page,
}) => {
  if (!database) throw new Error("Database not initialized");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const projectID = await addProject("System Coding Studio", "system-coding");
  const workspaceID = crypto.randomUUID();
  const attemptID = crypto.randomUUID();
  const sessionID = crypto.randomUUID();
  const shippedTicketID = crypto.randomUUID();

  let viewCalls = 0;
  const submittedPrompts: Array<{
    text: string;
    mode?: string | undefined;
    space?: string | undefined;
  }> = [];
  const diffedPaths: string[] = [];
  let undoCalls = 0;
  let shipCalls = 0;

  let codingView: PersonalCodingView = {
    workspaceID,
    space: "system",
    sessionId: sessionID,
    sessionTitle: "Wire OpenTelemetry",
    sessions: [
      {
        id: sessionID,
        space: "system",
        title: "Wire OpenTelemetry",
        state: "idle",
        updatedAt: new Date().toISOString(),
      },
    ],
    available: true,
    workspaceState: "ready",
    state: "idle",
    lastError: null,
    messages: [
      {
        id: "msg-u1",
        role: "user",
        text: "Wire OpenTelemetry exporter in infra/index.ts",
        tools: [],
      },
      {
        id: "msg-a1",
        role: "assistant",
        text: "Added OTLP exporter wiring to `infra/index.ts`.",
        tools: [{ name: "edit", status: "completed", title: "Edit infra/index.ts" }],
      },
    ],
    dirtyFiles: [
      { path: "infra/index.ts", status: "modified" },
      { path: "infra/otel.ts", status: "added" },
    ],
    branch: "main",
    canUndoLast: true,
  };

  await mockKabiroFunctions(page, {
    runtime: {
      startPersonal: async (_actor, targetProjectID) => {
        expect(targetProjectID).toBe(projectID);
        return {
          id: attemptID,
          projectId: projectID,
          workspaceId: workspaceID,
          workspaceKind: "personal",
          runtimeKind: "personal",
          ownerUserId: userID,
          state: "ready",
          generation: "1",
          revision: "a".repeat(40),
        };
      },
    },
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
    },
  });

  const workspacesDouble = {
    personalCodingView: async (_actor: string, targetWorkspaceID: string) => {
      expect(targetWorkspaceID).toBe(workspaceID);
      viewCalls += 1;
      return structuredClone(codingView);
    },
    sendPersonalCodingPrompt: async (
      _actor: string,
      targetWorkspaceID: string,
      input: { text: string; mode?: string; space?: string },
    ) => {
      expect(targetWorkspaceID).toBe(workspaceID);
      submittedPrompts.push({ text: input.text, mode: input.mode, space: input.space });
      codingView = {
        ...codingView,
        messages: [
          ...codingView.messages,
          { id: "msg-u2", role: "user", text: input.text, tools: [] },
          {
            id: "msg-a2",
            role: "assistant",
            text: "Proposed a 5xx alert policy for api-gateway.",
            tools: [{ name: "read", status: "completed", title: "Read infra/otel.ts" }],
          },
        ],
      };
      return structuredClone(codingView);
    },
    diffPersonalCodingFile: async (_actor: string, targetWorkspaceID: string, path: string) => {
      expect(targetWorkspaceID).toBe(workspaceID);
      diffedPaths.push(path);
      return {
        path,
        diff: "@@ -1,2 +1,4 @@\n+export const otelEnabled = true;\n+export const serviceName = 'api';",
      };
    },
    undoPersonalCoding: async (_actor: string, targetWorkspaceID: string) => {
      expect(targetWorkspaceID).toBe(workspaceID);
      undoCalls += 1;
      codingView = {
        ...codingView,
        dirtyFiles: [{ path: "infra/index.ts", status: "modified" }],
        canUndoLast: false,
      };
      return structuredClone(codingView);
    },
    shipPersonalCoding: async (_actor: string, targetWorkspaceID: string) => {
      expect(targetWorkspaceID).toBe(workspaceID);
      shipCalls += 1;
      codingView = {
        ...codingView,
        dirtyFiles: [],
        canUndoLast: false,
      };
      return {
        ticketId: shippedTicketID,
        changeId: crypto.randomUUID(),
        branch: "kabiro/system-otel",
        commitSha: "b".repeat(40),
      };
    },
  };

  await interceptFunctions(
    page,
    [
      "getPersonalCodingView",
      "sendPersonalCodingPrompt",
      "diffPersonalCodingFile",
      "undoPersonalCoding",
      "shipPersonalCoding",
    ],
    { workspaces: workspacesDouble as unknown as KabiroServices["workspaces"] },
  );

  // 1. Navigate to System Studio so speculative personal workspace pre-warm sets studioWorkspaceID.
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("navigation", { name: "System studio navigation" })).toBeVisible();

  // Start tracking setInterval calls before mounting PersonalCodingPanel.
  await page.evaluate(() => {
    const probe = window as IntervalProbeWindow;
    probe.__codingIntervalCount = 0;
    probe.__trackCodingIntervals = true;
  });

  // 2. Open Orchestrator drawer from System Studio -> mounts PersonalCodingPanel directly.
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();

  const panel = page.locator(".agent-panel");
  await expect(panel.getByText("Wire OpenTelemetry exporter in infra/index.ts")).toBeVisible();
  await expect(panel.getByText("Edit infra/index.ts")).toBeVisible();
  await expect(panel.getByText("Added OTLP exporter wiring to")).toBeVisible();
  await expect(panel.getByText("Build · main")).toBeVisible();

  // 3. Toggle Plan mode, submit a prompt, verify mode payload and reply, then switch back to Build.
  const modeGroup = panel.getByRole("group", { name: "Coding mode" });
  await modeGroup.getByRole("button", { name: "Plan", exact: true }).click();
  const composer = panel.locator('textarea[name="message"]');
  await expect(composer).toHaveAttribute("placeholder", "Plan system changes…");
  await expect(panel.getByText("Plan · main")).toBeVisible();

  await composer.fill("Plan an alert rule for 5xx spikes");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByText("Proposed a 5xx alert policy for api-gateway.")).toBeVisible();
  await expect(panel.getByText("Read infra/otel.ts")).toBeVisible();
  expect(submittedPrompts).toEqual([
    { text: "Plan an alert rule for 5xx spikes", mode: "plan", space: "system" },
  ]);

  await modeGroup.getByRole("button", { name: "Build", exact: true }).click();
  await expect(composer).toHaveAttribute("placeholder", "Edit system live…");
  await expect(panel.getByText("Build · main")).toBeVisible();

  // 4. Inspect dirty files bar, expand inline file diff, Undo last, and Ship to Review.
  await expect(panel.getByText("2 files", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Diff", exact: true }).click();
  await expect(panel.getByRole("button", { name: /infra\/index\.ts/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: /infra\/otel\.ts/ })).toBeVisible();

  await panel.getByRole("button", { name: /infra\/index\.ts/ }).click();
  await expect(
    panel.locator("pre").filter({ hasText: "+export const otelEnabled = true;" }),
  ).toBeVisible();
  expect(diffedPaths).toEqual(["infra/index.ts"]);

  await panel.getByRole("button", { name: "Undo last", exact: true }).click();
  await expect(panel.getByText("1 files", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Undo last", exact: true })).toHaveCount(0);
  expect(undoCalls).toBe(1);

  await panel.getByRole("button", { name: "Ship to Review", exact: true }).click();
  await expect(panel.getByText("Shipped to Review (kabiro/system-otel)")).toBeVisible();
  await expect(panel.getByRole("button", { name: /Open ticket/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Ship to Review", exact: true })).toHaveCount(0);
  expect(shipCalls).toBe(1);

  // 5. Verify scoped personal-coding SSE push refreshes PersonalCodingPanel without client polling,
  // while unrelated project lifecycle events do NOT trigger redundant refreshes.
  const callsBeforePush = viewCalls;
  await database.client`
    SELECT kabiro.notify_read_invalidation(${projectID}::uuid, 'lifecycle', ${projectID}::uuid)
  `;
  codingView = {
    ...codingView,
    messages: [
      ...codingView.messages,
      {
        id: "msg-a3",
        role: "assistant",
        text: "Scoped personal-coding SSE refreshed workspace state.",
        tools: [],
      },
    ],
  };
  await database.client`
    SELECT kabiro.notify_read_invalidation(${projectID}::uuid, 'personal-coding', ${workspaceID}::uuid, ${userID}::text)
  `;
  await expect(
    panel.getByText("Scoped personal-coding SSE refreshed workspace state."),
  ).toBeVisible();
  expect(viewCalls).toBe(callsBeforePush + 1);

  const codingIntervalCount = await page.evaluate(
    () => (window as IntervalProbeWindow).__codingIntervalCount ?? -1,
  );
  expect(codingIntervalCount).toBe(0);
  expect(errors).toEqual([]);
});
