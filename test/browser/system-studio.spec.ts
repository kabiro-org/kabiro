import { expect, type Page, type Route } from "@playwright/test";
import { z } from "zod";
import { createDatabase } from "#db/client";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { buildOtlpTracesPayload, insertStudioProject } from "../fixtures/agents-studio-fixtures";
import { test } from "../fixtures/browser-test";
import {
  browserBootstrap,
  browserFunction,
  compiledKabiroEndpoint,
  kabiroFunctionMatcher,
} from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase>;
let userID = "";
const projects: string[] = [];
const createdUserIDs: string[] = [];

async function addProject(
  name: string,
  slug: string,
  membership?: { role: "developer" | "product-contributor"; manageProject: boolean },
) {
  return insertStudioProject(database, userID, name, slug, projects, membership);
}

async function mockDeployTargetFunctions(
  page: Page,
  deployTargets: Partial<KabiroServices["deployTargets"]>,
) {
  const map: Array<[string, keyof KabiroServices["deployTargets"]]> = [
    ["listProjectDeployTargets", "list"],
    ["planProjectDeployPromotion", "plan"],
    ["approveAndApplyDeployPromotion", "approveAndApply"],
  ];
  const matchers = await Promise.all(
    map.filter(([, m]) => m in deployTargets).map(([name]) => kabiroFunctionMatcher(name)),
  );
  const endpoints = new Map<string, (request: Request) => Promise<Response>>();
  const handler = async (route: Route) => {
    const url = new URL(route.request().url());
    if (!matchers.some((matches) => matches(url))) return route.fallback();
    let endpoint = endpoints.get(url.origin);
    if (!endpoint) {
      endpoint = await compiledKabiroEndpoint({
        origin: url.origin,
        services: { deployTargets } as KabiroServices,
        session: async () => ({
          user: { id: "owned-browser-fixture" },
          session: { id: "owned-browser-session" },
        }),
        maintenance: async () => false,
        requireFresh: async () => {},
      });
      endpoints.set(url.origin, endpoint);
    }
    const input = route.request();
    const body = input.postDataBuffer();
    const headers = new Headers(input.headers());
    headers.delete("x-single-flight");
    const response = await endpoint(
      new Request(url, {
        method: input.method(),
        headers,
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  };
  await page.route("**/_server/**", handler);
  return async () => {
    await page.unroute("**/_server/**", handler);
  };
}

function createLiveDeployPromotionFixtures(projectID: string) {
  const now = new Date().toISOString();
  const targetId = crypto.randomUUID();
  const planHash = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const target: DeployTargetView = {
    id: targetId,
    projectId: projectID,
    name: "Production EU",
    slug: "production-eu",
    provider: "hetzner",
    environment: "production",
    stackName: "production-eu",
    workingDir: "infra",
    authMode: "token",
    oidcRoleArn: null,
    hasProviderSecret: true,
    secretKeys: ["DATABASE_URL"],
    stackConfig: { region: "fsn1" },
    stateBackendMode: "garage",
    stateBackendUrl: null,
    externalSecretRefs: [],
    lastReleaseVersion: null,
    lastCommitSha: null,
    lastDeployedAt: null,
    liveUrls: [],
    createdAt: now,
    updatedAt: now,
  };
  const plannedPromotion: DeployPromotionView = {
    id: crypto.randomUUID(),
    projectId: projectID,
    targetId,
    releaseId: null,
    releaseVersion: "1.4.2",
    commitSha: "abcdef1234567890",
    state: "plan_ready",
    executionMode: "kubernetes-pod",
    planHash,
    plan: {
      engine: "pulumi",
      refreshed: true,
      driftDetected: true,
      resources: [
        {
          urn: "urn:pulumi:prod::demo::hcloud:Server::api",
          type: "hcloud:Server",
          name: "api",
          action: "update",
          detail: "Changed: image",
        },
        {
          urn: "urn:pulumi:prod::demo::hcloud:LoadBalancer::edge",
          type: "hcloud:LoadBalancer",
          name: "edge",
          action: "create",
        },
      ],
      summary: { create: 1, update: 1, replace: 0, delete: 0 },
      outputs: { url: "https://prod-eu.example.com" },
      urls: ["https://prod-eu.example.com"],
    },
    liveUrls: [],
    summaryMessage: "Pulumi preview ready for v1.4.2",
    logs: "pulumi refresh + preview ok\n+ edge\n~ api",
    plannedBy: "owned-browser-fixture",
    approvedBy: null,
    approvedAt: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const appliedPromotion: DeployPromotionView = {
    ...plannedPromotion,
    state: "succeeded",
    liveUrls: ["https://prod-eu.example.com"],
    summaryMessage: "Deployed v1.4.2 to Production EU",
    logs: "pulumi up succeeded\nOutputs:\n  url: https://prod-eu.example.com",
    approvedBy: "owned-browser-fixture",
    approvedAt: now,
    completedAt: now,
  };
  return { target, plannedPromotion, appliedPromotion, planHash };
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async () => {
  for (const projectID of projects.splice(0)) {
    await deleteKabiroProject(projectID, database);
  }
  for (const accountID of createdUserIDs.splice(0)) {
    await database.client`DELETE FROM auth."session" WHERE user_id = ${accountID}`;
    await database.client`DELETE FROM auth."account" WHERE user_id = ${accountID}`;
    await database.client`DELETE FROM auth."user" WHERE id = ${accountID}`;
  }
  await database?.client.end();
});

test("Signals OTel setup card ingests real OTLP traces into topology canvas with node inspector and AI Focus Chip handoff", async ({
  page,
}) => {
  const projectID = await addProject("OTel Topology Project", "otel-topo", {
    role: "developer",
    manageProject: true,
  });

  await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,description,instructions,created_by)
    VALUES(${crypto.randomUUID()},${projectID},'customer-support-agent','Customer Support Agent','Handles support tickets','Help customers.',${userID})`;

  // 1. Open System Studio -> Signals and create an OTel-enabled endpoint
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("button", { name: /OTel Topology Project, open project menu/i }),
  ).toBeVisible();
  const systemNav = page.getByRole("navigation", { name: "System studio navigation" });
  await systemNav.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Inputs & publishing" })).toBeVisible();
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.locator("form.input-editor input[required]").fill("Prod OTel");
  await page.locator('section[aria-label="OpenTelemetry traces"] [role="checkbox"]').click();
  await page.locator('form.input-editor button[type="submit"]').click();

  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(page.getByText("OpenTelemetry environment variable")).toBeVisible();
  const otlpBaseUrl = await urlInput.inputValue();

  // 2. Post real OTLP/HTTP JSON traces and confirm hook overview updates
  const otlpRes = await page.request.post(`${otlpBaseUrl}/v1/traces`, {
    headers: { "content-type": "application/json" },
    data: buildOtlpTracesPayload(),
  });
  expect(otlpRes.status()).toBe(200);

  await page.getByRole("button", { name: "Back to overview" }).click();
  await expect(page.getByText(/Last received/i)).toBeVisible();
  await expect(page.getByText(/2 production agent traces recorded/i)).toBeVisible();

  // 3. Topology canvas renders observed service & agent nodes + node inspector
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  await expect(page.locator('[data-system-node="service:support-api"]')).toBeVisible();
  const agentNode = page.locator('[data-system-node="agent:customer-support-agent"]');
  await expect(agentNode).toBeVisible();
  await expect(agentNode).toContainText("prompt-v2");
  await agentNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect or change with AI" })).toBeVisible();

  // 4. Add component hands off to side-by-side AI drawer with Focus Chip tracking selected node
  await page.getByRole("button", { name: "Add component" }).click();
  await page.getByRole("menuitem", { name: /PostgreSQL Database/i }).click();
  await expect(page.locator("[data-studio-focus]")).toBeVisible();
  await agentNode.click();
  await expect(page.locator('[data-studio-focus="agent:customer-support-agent"]')).toBeVisible();
});

test("Deploy Target Wizard, honest Dry-run Promotion Dock, and Releases tab work end-to-end", async ({
  page,
}) => {
  const projectID = await addProject("Deploy Wizard Project", "deploy-wizard", {
    role: "developer",
    manageProject: true,
  });

  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });

  // 1. 3-step Deploy Target Wizard (Hetzner Cloud -> How to get credentials -> Verify -> Save)
  await page.getByRole("button", { name: "Connect target" }).first().click();
  await expect(page.getByRole("button", { name: /Hetzner Cloud/ })).toBeVisible();
  await page.getByPlaceholder("Production EU").fill("Production EU");
  await page.getByRole("button", { name: /Continue/ }).click();

  await page.getByRole("button", { name: "How to get credentials" }).click();
  await expect(page.getByRole("link", { name: /Open Hetzner Cloud Console/i })).toBeVisible();
  await expect(page.getByText("setup.sh")).toHaveCount(0);
  await page.getByRole("button", { name: /Continue/ }).click();

  await expect(page.getByText(/No credentials entered yet/i)).toBeVisible();
  await expect(page.getByText(/Encrypted state backend ready/i)).toBeVisible();
  await expect(page.getByText(/Live OTLP telemetry auto-wired/i)).toBeVisible();
  await page.getByRole("button", { name: "Save target" }).click();

  await expect(page.getByText("Production EU")).toBeVisible();
  await expect(page.getByText("Kabiro Garage state")).toBeVisible();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(
    page.getByText(/No provider token or kubeconfig|OpenBao secret store is not configured/i),
  ).toBeVisible();

  // 2. Promotion Dock produces an honest Dry-run estimate when no runner is configured & discards cleanly
  const sysNav = page.getByRole("navigation", { name: "System studio navigation" });
  await sysNav.getByRole("button", { name: "Topology", exact: true }).click();
  await expect(page.getByRole("button", { name: /Production EU/ })).toBeVisible();

  await page.getByRole("button", { name: "Plan deploy" }).click();
  await expect(page.getByText("Dry-run estimate").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Approve & Deploy/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Discard plan" }).click();
  await expect(page.getByRole("button", { name: "Plan deploy" })).toBeVisible();

  // 3. Releases tab shows Live environments matrix & Deployment audit trail
  await sysNav.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Live environments")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Deployment audit trail" })).toBeVisible();
});

test("Promotion Dock completes live Pulumi plan -> Approve & Deploy lifecycle", async ({
  page,
}) => {
  const projectID = await addProject("Live Promotion Project", "live-promo", {
    role: "developer",
    manageProject: true,
  });
  const fixtures = createLiveDeployPromotionFixtures(projectID);
  let activeTarget: DeployTargetView = fixtures.target;
  let activePromotions: DeployPromotionView[] = [];
  let appliedPlanHash: string | null = null;

  await mockDeployTargetFunctions(page, {
    list: async () => ({
      targets: [activeTarget],
      promotions: activePromotions,
      canManage: true,
      secretStoreConfigured: true,
      runnerConfigured: true,
      runnerMode: "kubernetes-pod",
      oidcIssuerUrl: null,
      oidcPublicHttpsReady: false,
    }),
    plan: async () => {
      activePromotions = [fixtures.plannedPromotion];
      return fixtures.plannedPromotion;
    },
    approveAndApply: async (_actorID, _projectID, _promotionID, expectedPlanHash) => {
      appliedPlanHash = expectedPlanHash;
      activeTarget = {
        ...activeTarget,
        lastReleaseVersion: "1.4.2",
        lastDeployedAt: fixtures.appliedPromotion.completedAt,
        liveUrls: ["https://prod-eu.example.com"],
      };
      activePromotions = [fixtures.appliedPromotion];
      return { promotion: fixtures.appliedPromotion, target: activeTarget };
    },
  });

  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /Production EU/ })).toBeVisible();

  // 1. Run live Pulumi plan -> verify diff counts, drift badge, details expansion, and Approve button
  await page.getByRole("button", { name: "Plan deploy" }).click();
  await expect(page.getByText("Dry-run estimate")).toHaveCount(0);
  await expect(page.getByText("Remote drift detected")).toBeVisible();
  const approveButton = page.getByRole("button", { name: /Approve & Deploy v1\.4\.2/ });
  await expect(approveButton).toBeVisible();

  await page.getByRole("button", { name: "Plan details" }).click();
  await expect(page.getByText("pulumi refresh + preview ok")).toBeVisible();

  // 2. Approve & Deploy -> verifies exact plan hash passed and Visit live URL appears
  await approveButton.click();
  await expect(approveButton).toHaveCount(0);
  await expect(page.getByText("Deployed v1.4.2 to Production EU")).toBeVisible();
  await expect(
    page.locator('[data-canvas-dock="true"]').getByRole("link", { name: /Visit/ }),
  ).toHaveAttribute("href", /^https:\/\/prod-eu\.example\.com\/?$/);
  expect(appliedPlanHash).toBe(fixtures.planHash);
});

test("Contributor role is fenced from System dock access and cannot connect or manage deploy targets", async ({
  page,
  browser,
}) => {
  const projectID = await addProject("Role Fence Project", "role-fence", {
    role: "developer",
    manageProject: true,
  });

  const contributorEmail = `contributor-${crypto.randomUUID().slice(0, 8)}@system-fence.test`;
  const contributorPassword = "contributor-fence-password-123";
  const created = z
    .object({ id: z.uuid() })
    .parse(
      await serverCall(
        browserFunction(page, "createAccount", [
          { name: "Product Contributor", email: contributorEmail, password: contributorPassword },
        ]),
      ),
    );
  createdUserIDs.push(created.id);
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
    VALUES(${projectID},${created.id},'product-contributor',false,${userID})`;

  const contributorContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  try {
    const contributorPage = await contributorContext.newPage();
    await contributorPage.goto("/");
    await contributorPage.getByLabel("Email").fill(contributorEmail);
    await contributorPage.getByLabel("Password").fill(contributorPassword);
    await contributorPage.getByRole("button", { name: "Sign in" }).click();
    await expect(contributorPage.locator("main.kabiro-desktop")).toBeVisible();

    // 1. On the Project workspace, System dock item is disabled for non-developer Contributors
    await contributorPage.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
    await expect(
      contributorPage.getByRole("button", { name: "Agents", exact: true }),
    ).toBeEnabled();
    await expect(
      contributorPage.getByRole("button", { name: "System", exact: true }),
    ).toBeDisabled();

    // 2. Direct visit to /system -> Targets tab hides Connect target & target management actions
    await contributorPage.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
    const sysNav = contributorPage.getByRole("navigation", { name: "System studio navigation" });
    await sysNav.getByRole("button", { name: "Targets", exact: true }).click();
    await expect(contributorPage.getByText(/No deploy targets connected yet/i)).toBeVisible();
    await expect(contributorPage.getByRole("button", { name: "Connect target" })).toHaveCount(0);
    await expect(
      contributorPage.getByRole("heading", { name: "Connect a deploy target" }),
    ).toHaveCount(0);
  } finally {
    await contributorContext.close();
  }
});
