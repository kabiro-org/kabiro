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
} from "../../fixtures/integration-helpers";
import { browserBootstrap, mockKabiroRpc } from "../../fixtures/rpc";

export async function signIn(page: Page) {
  await page.goto("/", { waitUntil: "networkidle" });
  await page.getByLabel("Email").fill(process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local");
  await page
    .getByLabel("Password")
    .fill(process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("main.kabiro-desktop")).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Workspace dock" })
      .or(page.getByRole("button", { name: /^Account menu for / }))
      .first(),
  ).toBeVisible();
}

async function deleteKabiroProject(
  projectID: string,
  ownedDatabase?: ReturnType<typeof createDatabase>,
) {
  const database = ownedDatabase ?? createDatabase(1);
  try {
    await database.client.begin(async (tx) => {
      const [scope] = await tx<{ name: string }[]>`SELECT current_database() AS name`;
      if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.name))
        throw Error("UI fixture deletion requires its explicitly owned disposable database");
      const [external] =
        await tx`SELECT id FROM kabiro.workspace WHERE project_id = ${projectID} AND (actor_uid IS NOT NULL OR spec IS NOT NULL) AND COALESCE(actor_uid::text, '') NOT LIKE 'e205a11d-%' LIMIT 1`;
      if (external) throw Error("UI fixture has native execution or retained Source");
      for (const table of ["review_feedback", "review_media", "verification"] as const)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      for (const table of ["workspace", "ticket", "library_item"] as const)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.project WHERE id = ${projectID}`;
    });
  } finally {
    if (!ownedDatabase) await database.client.end({ timeout: 3 });
  }
}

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
  await page.goto(credentials.baseURL ?? "/", { waitUntil: "networkidle" });
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (credentials.waitFor === "desktop") {
    await expect(page.locator("main.kabiro-desktop")).toBeVisible();
  } else if (credentials.waitFor === "dock") {
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
  }
}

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

/** Open Settings via the Top Dock avatar popover. */
export async function openSettingsFromDock(page: Page) {
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
}

/** Open the Top Dock project switcher, filter by `text` (name or slug), and select the matching project. */
export async function selectProjectFromMenu(page: Page, text: string) {
  await openProjectMenu(page);
  const popover = page.locator("#project-popover");
  await popover.getByRole("searchbox").fill(text);
  const escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const bySlug = popover.locator(`.project-row[data-project-slug="${escaped}"]`);
  const byName = popover.locator(".project-row").filter({ hasText: text });
  await bySlug.or(byName).first().click();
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
    await mockKabiroRpc(page, { workspaces: unavailableWorkspaceMocks(options.mockNoRuntime) });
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
    traceId: "otlp-http-1",
    spanId: "s1",
    name: "GET /api/orders",
    startTimeUnixNano: "1764900000000000000",
    endTimeUnixNano: "1764900000042000000",
    status: { code: 1 },
    attrs: {
      "http.route": "/api/orders",
    },
  },
  {
    traceId: "otlp-http-1",
    spanId: "s2",
    parentSpanId: "s1",
    name: "SELECT orders",
    startTimeUnixNano: "1764900000005000000",
    endTimeUnixNano: "1764900000014000000",
    status: { code: 1 },
    attrs: {
      "db.system": "postgresql",
    },
  },
];

export function buildOtlpTracesPayload(options?: {
  serviceName?: string;
  version?: string;
  environment?: string;
}) {
  const spans = OTLP_SPANS.map(({ attrs, ...meta }) => ({
    ...meta,
    attributes: toOtlpAttrs(attrs),
  }));
  const resource = {
    attributes: toOtlpAttrs({
      "service.name": options?.serviceName ?? "support-api",
      "service.version": options?.version ?? "1.2.0",
      "deployment.environment.name": options?.environment ?? "production",
    }),
  };
  return { resourceSpans: [{ resource, scopeSpans: [{ spans }] }] };
}
