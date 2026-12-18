import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import type { DesktopBackgroundKey } from "#domain/interface";
import { CommandError } from "../../../apps/kabiro/src/shared/command-error";
import { openProjectMenu } from "../../fixtures/browser-test";
import {
  type SeedProjectGraphOptions,
  type SeedTicketInput,
  seedMember,
  seedProjectGraph,
  seedTicket,
  withEnvSync,
} from "../../fixtures/integration-helpers";
import { browserBootstrap, mockKabiroFunctions } from "../../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../../fixtures/kabiro-fixture";

type BrowserProjectSeed = {
  id?: string;
  name: string;
  slugPrefix?: string;
  slug?: string;
  repositoryUrl?: string;
  desktopBackgroundKey?: DesktopBackgroundKey;
  membership?: SeedProjectGraphOptions["membership"];
  ticket?: SeedProjectGraphOptions["ticket"];
  tickets?: readonly SeedTicketInput[];
};

/** Sign in with explicit credentials and optional origin/wait condition. */
export async function signInAs(
  page: Page,
  credentials: {
    baseURL?: string;
    email: string;
    password: string;
    waitFor?: "desktop" | "dock" | "none";
  },
) {
  await page.goto(credentials.baseURL ?? "/");
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (credentials.waitFor === "desktop") {
    await expect(page.locator("main.kabiro-desktop")).toBeVisible();
  } else if (credentials.waitFor === "dock") {
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
  }
}

/** Open a database pool bound to an owned host's DATABASE_URL without mutating global env. */
export const databaseForURL = (databaseURL: string, maxConnections = 1) =>
  withEnvSync({ DATABASE_URL: databaseURL }, () => createDatabase(maxConnections));

/** Service double rejecting `ensurePersonalSource` for planning/UI-only specs. */
export function unavailableWorkspaceMocks(message = "Owned browser fixture starts no runtime") {
  const unavailable = async () => {
    throw new CommandError("unavailable", message);
  };
  return {
    sources: {
      get: unavailable,
      ensure: unavailable,
      ensurePersonal: unavailable,
      ensureChange: unavailable,
    },
  };
}

/** Reject `ensurePersonalSource` with an explicit unavailable error for planning/UI-only specs. */
export async function mockUnavailableWorkspaceRuntime(
  page: Page,
  message = "Owned browser fixture starts no runtime",
) {
  await mockKabiroFunctions(page, { workspaces: unavailableWorkspaceMocks(message) });
}

/** Open Settings via the Top Dock avatar popover. */
export async function openSettingsFromDock(page: Page) {
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
}

/** Open the Top Dock project switcher and select the button matching `text`. */
export async function selectProjectFromMenu(page: Page, text: string) {
  await openProjectMenu(page);
  await page.locator("#project-popover").getByRole("button").filter({ hasText: text }).click();
}

/** Assert the page has no horizontal overflow beyond `maxWidth` (or `innerWidth + tolerance`). */
export async function expectNoHorizontalOverflow(page: Page, maxWidth?: number, tolerance = 1) {
  if (maxWidth !== undefined) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      maxWidth,
    );
  } else {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(tolerance);
  }
}

/** Seed a Project (+ optional membership/tickets) owned by an existing signed-in user. */
export async function seedBrowserProject(
  database: ReturnType<typeof createDatabase>,
  userId: string,
  opts: BrowserProjectSeed,
) {
  const projectId = opts.id ?? crypto.randomUUID();
  const slug =
    opts.slug ??
    (opts.slugPrefix
      ? `${opts.slugPrefix}-${projectId.slice(0, 8)}`
      : `project-${projectId.slice(0, 8)}`);
  const seeded = await seedProjectGraph(database.client, {
    existingUserId: userId,
    projectId,
    projectSlug: slug,
    projectName: opts.name,
    ...(opts.repositoryUrl ? { repositoryUrl: opts.repositoryUrl } : {}),
    ...(opts.desktopBackgroundKey ? { desktopBackgroundKey: opts.desktopBackgroundKey } : {}),
    membership: opts.membership ?? false,
    ...(opts.ticket !== undefined ? { ticket: opts.ticket } : {}),
    ...(opts.tickets !== undefined ? { tickets: opts.tickets } : {}),
  });
  await notifyInvalidation(database.db, [
    { projectId: seeded.projectId, scope: "projects" },
    { projectId: seeded.projectId, scope: "planning" },
  ]);
  return seeded;
}

/**
 * Shared signed-in browser test session that owns its DB pool and guarantees cleanup
 * of every seeded Project and created test user in `dispose()`.
 */
export async function createBrowserSession(
  page: Page,
  options: {
    maxConnections?: number;
    mockNoRuntime?: string;
    projectDefaults?: Partial<Omit<BrowserProjectSeed, "id" | "name" | "slugPrefix" | "slug">>;
  } = {},
) {
  await signIn(page);
  const userID = (await browserBootstrap(page)).session.user.id;
  const database = createDatabase(options.maxConnections ?? 1);
  const projectIds: string[] = [];
  const createdUserIds: string[] = [];

  if (options.mockNoRuntime) {
    await mockUnavailableWorkspaceRuntime(page, options.mockNoRuntime);
  }

  return {
    database,
    userID,
    async addProject(opts: BrowserProjectSeed) {
      const seeded = await seedBrowserProject(database, userID, {
        ...options.projectDefaults,
        ...opts,
      });
      projectIds.push(seeded.projectId);
      return seeded;
    },
    trackProject(projectId: string) {
      projectIds.push(projectId);
    },
    async addTicket(projectId: string, ticket: SeedTicketInput) {
      const id = await seedTicket(database.client, projectId, userID, ticket);
      await notifyInvalidation(database.db, [{ projectId, scope: "planning" }]);
      return id;
    },
    addMember(
      projectId: string,
      memberUserId: string,
      role: "developer" | "product-contributor",
      manageProject = false,
    ) {
      return seedMember(database.client, projectId, memberUserId, {
        role,
        manageProject,
        updatedBy: userID,
      });
    },
    trackUser(accountId: string) {
      createdUserIds.push(accountId);
    },
    async dispose(pageToClose?: Page) {
      if (pageToClose) await pageToClose.close();
      try {
        for (const projectId of projectIds.splice(0)) {
          await deleteKabiroProject(projectId, database);
        }
        for (const accountId of createdUserIds.splice(0)) {
          await database.client`DELETE FROM auth."session" WHERE user_id = ${accountId}`;
          await database.client`DELETE FROM auth."account" WHERE user_id = ${accountId}`;
          await database.client`DELETE FROM auth."user" WHERE id = ${accountId}`;
        }
      } finally {
        await database.client.end();
      }
    },
  };
}

function toOtlpAttrs(entries: Record<string, string | number>) {
  return Object.entries(entries).map(([key, value]) => ({
    key,
    value:
      typeof value === "string"
        ? { stringValue: value }
        : Number.isInteger(value)
          ? { intValue: String(value) }
          : { doubleValue: value },
  }));
}

const OTLP_SPANS = [
  {
    traceId: "polish-v1-a",
    spanId: "s1",
    startTimeUnixNano: "1764900000000000000",
    endTimeUnixNano: "1764900001820000000",
    status: { code: 2, message: "Escalation policy missed for >500 EUR" },
    attrs: {
      "gen_ai.prompt.version": "prompt-v1",
      "gen_ai.usage.input_tokens": 210,
      "gen_ai.usage.output_tokens": 95,
      "feedback.score": 0.35,
      "gen_ai.prompt": "Refund 780 EUR for max@example.com.",
      "gen_ai.completion": "Sure, refunding 780 EUR right away.",
    },
  },
  {
    traceId: "polish-v2-a",
    spanId: "s2",
    startTimeUnixNano: "1764900100000000000",
    endTimeUnixNano: "1764900100790000000",
    attrs: {
      "gen_ai.prompt.version": "prompt-v2",
      "gen_ai.usage.input_tokens": 155,
      "gen_ai.usage.output_tokens": 62,
      "feedback.score": 0.96,
      "gen_ai.prompt": "I need a 780 EUR refund.",
      "gen_ai.completion": "Refunds over 500 EUR are escalated to our Billing Team.",
    },
  },
];

export function buildOtlpTracesPayload(options?: {
  serviceName?: string;
  agentSlug?: string;
  environment?: string;
}) {
  const agent = options?.agentSlug ?? "customer-support-agent";
  const shared = { "gen_ai.agent.name": agent, "gen_ai.request.model": "gpt-6.1-sol" };
  const spans = OTLP_SPANS.map(({ attrs, ...meta }) => ({
    ...meta,
    name: `agent.${agent}`,
    attributes: toOtlpAttrs({ ...shared, ...attrs }),
  }));
  const resource = {
    attributes: toOtlpAttrs({
      "service.name": options?.serviceName ?? "support-api",
      "deployment.environment.name": options?.environment ?? "production",
    }),
  };
  return { resourceSpans: [{ resource, scopeSpans: [{ spans }] }] };
}
