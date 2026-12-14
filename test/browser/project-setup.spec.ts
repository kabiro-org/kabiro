import { expect } from "@playwright/test";
import { type ProjectSetupView, setupInspectionView, setupReadiness } from "#domain/project";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import {
  expectNoHorizontalOverflow,
  mockUnavailableWorkspaceRuntime,
} from "./support/browser-seed";
import {
  makeSetupDraft,
  nativePreparationReadiness,
  openSetupDialog,
  SETUP_VIEWPORT_DEVICES,
  test,
} from "./support/project-setup";

test.setTimeout(30_000);

for (const device of SETUP_VIEWPORT_DEVICES.slice(0, 2)) {
  test.describe(`project setup on ${device.name}`, () => {
    test.use({
      viewport: { width: device.width, height: device.height },
      hasTouch: device.hasTouch,
    });

    test("creates a starter project, displays readiness, and opens the project", async ({
      page,
      signIn,
    }) => {
      let draft: ProjectSetupView | null = null;
      const projectID = crypto.randomUUID();
      await mockKabiroFunctions(page, {
        setup: {
          draft: async () => draft,
          create: async (_actor, input) => {
            draft = makeSetupDraft({
              name: input.name,
              slug: input.slug,
              kind: input.kind,
              state: "created",
              projectID,
            });
            return draft;
          },
          readiness: async () => setupReadiness.parse(nativePreparationReadiness()),
          reset: async () => {
            draft = null;
            return null;
          },
        },
      });
      await mockUnavailableWorkspaceRuntime(page);

      const panel = await openSetupDialog(page, signIn);
      await panel.getByLabel("Project name").fill("Starter Demo");
      await panel.getByRole("button", { name: "Create project", exact: true }).click();
      await expect(panel.getByRole("region", { name: "Project preparation" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "Open project", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });

    test("shows deterministic missing-config Orchestrator handover for imported projects", async ({
      page,
      signIn,
    }) => {
      const projectID = crypto.randomUUID();
      const draft = makeSetupDraft({
        kind: "import",
        state: "created",
        projectID,
      });
      let checks = 0;
      await mockKabiroFunctions(page, {
        setup: {
          draft: async () => draft,
          inspection: async () =>
            setupInspectionView.parse({
              id: crypto.randomUUID(),
              projectID,
              sourceCommit: "a".repeat(40),
              state: "failed",
              output: null,
              failure:
                "Missing required configuration files: .kabiro/system.json. Open Kabiro's Orchestrator to author them.",
            }),
          inspect: async () => {
            checks++;
            return setupInspectionView.parse({
              id: crypto.randomUUID(),
              projectID,
              sourceCommit: "a".repeat(40),
              state: "complete",
              output: null,
              failure: null,
            });
          },
          readiness: async () => setupReadiness.parse(nativePreparationReadiness()),
        },
      });
      await mockUnavailableWorkspaceRuntime(page);

      const panel = await openSetupDialog(page, signIn);
      await expect(panel.getByText(/Open Kabiro's Orchestrator/)).toBeVisible();
      await panel.getByRole("button", { name: "Inspect project setup", exact: true }).click();
      await expect.poll(() => checks).toBe(1);
    });
  });
}
