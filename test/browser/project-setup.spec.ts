import { expect } from "@playwright/test";
import type { SetupInspectionView } from "#domain/project";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import {
  expectNoHorizontalOverflow,
  mockUnavailableWorkspaceRuntime,
} from "./support/browser-seed";
import {
  makeSetupResult,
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
      const projectID = crypto.randomUUID();
      await mockKabiroFunctions(page, {
        setup: {
          controller: {
            create: async (
              _actor: string,
              input: { name: string; slug: string; kind: "starter" | "import" },
            ) =>
              makeSetupResult({
                name: input.name,
                slug: input.slug,
                kind: input.kind,
                projectID,
              }),
          } as never,
          readiness: {
            status: async () => nativePreparationReadiness(),
            retryTask: async () => nativePreparationReadiness(),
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
      let checks = 0;
      await mockKabiroFunctions(page, {
        setup: {
          controller: {
            create: async (
              _actor: string,
              input: { name: string; slug: string; kind: "starter" | "import" },
            ) =>
              makeSetupResult({
                name: input.name,
                slug: input.slug,
                kind: "import",
                projectID,
              }),
          } as never,
          inspection: {
            view: async (): Promise<SetupInspectionView> => ({
              id: crypto.randomUUID(),
              projectID,
              sourceCommit: "a".repeat(40),
              state: "failed",
              failure:
                "Missing required configuration files: .kabiro/system.json. Open Kabiro's Orchestrator to author them.",
            }),
            start: async (): Promise<SetupInspectionView> => {
              checks++;
              return {
                id: crypto.randomUUID(),
                projectID,
                sourceCommit: "a".repeat(40),
                state: "complete",
                failure: null,
              };
            },
          } as never,
          readiness: {
            status: async () => nativePreparationReadiness(),
            retryTask: async () => nativePreparationReadiness(),
          },
        },
      });
      await mockUnavailableWorkspaceRuntime(page);

      const panel = await openSetupDialog(page, signIn);
      await panel.getByRole("button", { name: /Import Git/ }).click();
      await panel.getByLabel("Project name").fill("Imported Demo");
      await panel.getByLabel("Git URL").fill("https://github.com/team/imported.git");
      await panel.getByRole("button", { name: "Import project", exact: true }).click();
      await expect(panel.getByText(/Open Kabiro's Orchestrator/)).toBeVisible();
      await panel.getByRole("button", { name: "Inspect project setup", exact: true }).click();
      await expect.poll(() => checks).toBe(1);
    });
  });
}
