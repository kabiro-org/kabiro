import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import type { DesktopBackgroundKey } from "#domain/interface";
import { CommandError } from "../../../apps/kabiro/src/shared/command-error";
import { openProjectMenu } from "../../fixtures/browser-test";
import {
  type SeedProjectGraphOptions,
  type SeedTicketInput,
  type SqlExecutor,
  seedProjectGraph,
} from "../../fixtures/integration-helpers";
import { browserBootstrap, mockKabiroFunctions } from "../../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../../support/kabiro-fixture";
import { luminance } from "../../support/visual-contrast";

export type BrowserProjectSeed = {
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
export function databaseForURL(databaseURL: string, maxConnections = 1) {
  const previous = process.env["DATABASE_URL"];
  process.env["DATABASE_URL"] = databaseURL;
  try {
    return createDatabase(maxConnections);
  } finally {
    if (previous === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previous;
  }
}

/** Service double rejecting `ensurePersonalSource` for planning/UI-only specs. */
export function unavailableWorkspaceMocks(message = "Owned browser fixture starts no runtime") {
  return {
    ensurePersonalSource: async () => {
      throw new CommandError("unavailable", message);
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

/** Wait two animation frames so layout and reactive effects settle. */
export async function waitTwoFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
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

/** Assert WCAG >= 4.5 contrast for the active desktop background accent & muted surface text. */
export async function expectDesktopBackgroundContrast(
  page: Page,
  opts?: { expectedAccent?: string | undefined; expectedImage?: string | undefined },
) {
  const colors = await page.locator("main.kabiro-desktop").evaluate(async (element, checkImg) => {
    const style = getComputedStyle(element);
    let path = "",
      width = 0;
    if (checkImg) {
      path = style.getPropertyValue("--desktop-art").match(/url\(["']?([^"')]+)["']?\)/)?.[1] ?? "";
      if (!path) throw new Error("Project artwork is absent");
      const image = new Image();
      image.src = path;
      await image.decode();
      width = image.naturalWidth;
    }
    return {
      path,
      width,
      accent: style.getPropertyValue("--color-river-deep").trim(),
      inverse: style.getPropertyValue("--color-ink-inverse").trim(),
      surface: style.getPropertyValue("--surface-rgb").trim(),
      muted: style.getPropertyValue("--color-ink-muted").trim(),
      alpha: Number(style.getPropertyValue("--material-window").match(/\/\s*([\d.]+)%/)?.[1]) / 100,
    };
  }, Boolean(opts?.expectedImage));
  if (opts?.expectedAccent) expect(colors.accent).toBe(opts.expectedAccent);
  if (opts?.expectedImage) {
    expect(colors.path).toBe(opts.expectedImage);
    expect(colors.width).toBeGreaterThanOrEqual(1792);
    expect(colors.width).toBeLessThanOrEqual(2560);
  }
  const hex = (value: string) =>
    [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
  const ratio = (a: number[], b: number[]) => (luminance(a) + 0.05) / (luminance(b) + 0.05);
  expect(ratio(hex(colors.inverse), hex(colors.accent))).toBeGreaterThanOrEqual(4.5);
  const darkest = colors.surface.split(" ").map((v) => Number(v) * colors.alpha);
  expect(ratio(darkest, hex(colors.muted))).toBeGreaterThanOrEqual(4.5);
}

/** Insert a single human-authored Wiki page with its initial revision. */
export async function seedKnowledgePage(
  sql: SqlExecutor,
  input: {
    id?: string;
    revisionId?: string;
    projectId: string;
    userId: string;
    slug: string;
    title: string;
    body: string;
    commitSha?: string;
  },
) {
  const id = input.id ?? crypto.randomUUID();
  const revisionId = input.revisionId ?? crypto.randomUUID();
  const commitSha = input.commitSha ?? "a".repeat(40);
  const revisions = JSON.stringify([
    {
      id: revisionId,
      ordinal: 1,
      kind: "human",
      title: input.title,
      body: input.body,
      sourceCommitSha: commitSha,
      citations: [],
      generationId: null,
      createdBy: input.userId,
      createdAt: new Date().toISOString(),
    },
  ]);
  await sql`INSERT INTO kabiro.knowledge_page(id, project_id, slug, title, current_revision_id, current_body, generated_body, source_commit_sha, revisions, created_by)
    VALUES(${id}, ${input.projectId}, ${input.slug}, ${input.title}, ${revisionId}, ${input.body}, ${input.body}, ${commitSha}, ${revisions}::jsonb, ${input.userId})`;
  return { id, revisionId };
}

/** Record a succeeded Wiki generation on a seeded Project. */
export async function seedKnowledgeGeneration(
  sql: SqlExecutor,
  input: {
    projectId: string;
    userId: string;
    commitSha?: string;
    pageCount?: number | null;
    conflictCount?: number | null;
  },
) {
  const now = new Date().toISOString();
  const gen = {
    id: crypto.randomUUID(),
    projectId: input.projectId,
    state: "succeeded",
    sourceCommitSha: input.commitSha ?? "a".repeat(40),
    pageCount: input.pageCount ?? null,
    conflictCount: input.conflictCount ?? null,
    failure: null,
    createdBy: input.userId,
    modelId: null,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  await sql`UPDATE kabiro.project
    SET knowledge_state = jsonb_build_object('generations', jsonb_build_array(${JSON.stringify(gen)}::jsonb))
    WHERE id = ${input.projectId}`;
}

/** Seed a Project (+ optional membership/tickets) owned by an existing signed-in user. */
export async function seedBrowserProject(
  sql: SqlExecutor,
  userId: string,
  opts: BrowserProjectSeed,
) {
  const projectId = opts.id ?? crypto.randomUUID();
  const slug =
    opts.slug ??
    (opts.slugPrefix
      ? `${opts.slugPrefix}-${projectId.slice(0, 8)}`
      : `project-${projectId.slice(0, 8)}`);
  return seedProjectGraph(sql, {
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
      const seeded = await seedBrowserProject(database.client, userID, {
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
      const id = ticket.id ?? crypto.randomUUID();
      await database.client`
        INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by, trashed_at, trashed_by)
        VALUES(
          ${id}, ${projectId}, ${ticket.title ?? `Fixture Ticket ${id.slice(0, 8)}`},
          ${ticket.description ?? ""}, ${ticket.state ?? "inbox"}, ${userID},
          ${ticket.trashedAt ?? null}, ${ticket.trashedBy ?? null}
        )
      `;
      return id;
    },
    async addMember(
      projectId: string,
      memberUserId: string,
      role: "developer" | "product-contributor",
      manageProject = false,
    ) {
      await database.client`
        INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
        VALUES(${projectId}, ${memberUserId}, ${role}, ${manageProject}, ${userID})
      `;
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
