import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import {
  type ProjectSetupView,
  projectSetupView,
  setupInspectionView,
  setupReadiness,
} from "#domain/project";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { mockUnavailableWorkspaceRuntime } from "./support/browser-seed";
import {
  nativePreparationReadiness,
  openImportedSetup,
  openSetupDialog,
  portQuestionInspection,
  SETUP_VIEWPORT_DEVICES,
  test,
} from "./support/project-setup";

test.setTimeout(30_000);

for (const device of SETUP_VIEWPORT_DEVICES) {
  test.describe(`retained import recovery on ${device.name}`, () => {
    test.use({
      viewport: { width: device.width, height: device.height },
      hasTouch: device.hasTouch,
    });
    test("starts another draft explicitly without replaying the previous import", async ({
      page,
      signIn,
    }) => {
      let draft: ProjectSetupView | null = projectSetupView.parse({
        id: crypto.randomUUID(),
        name: "Private app",
        slug: "first-import",
        kind: "import",
        sourceURL: "https://github.com/team/private.git",
        state: "checking",
        projectID: null,
        commandID: crypto.randomUUID(),
        failure:
          "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import.",
      });
      const previousID = draft.id;
      let starts = 0,
        imports = 0;
      await mockKabiroFunctions(page, {
        setup: {
          draft: async () => draft,
          reset: async (_actor, id) => {
            expect(id).toBe(previousID);
            starts++;
            draft = null;
            return draft;
          },
          create: async () => {
            imports++;
            throw new Error("Opening a draft must not import");
          },
        },
      });
      const setup = await openSetupDialog(page, async (target) => {
        await signIn(target);
        await expect(
          target.getByText("Choose a Project to open its Ticket board.", { exact: true }),
        ).toBeVisible();
      });
      await expect(
        setup.getByText(
          "Your previous repository and setup are retained. Use a different repository name for the new setup.",
        ),
      ).toBeVisible();
      await page.screenshot({ path: `.kabiro/test-results/setup-new-attempt-${device.name}.png` });
      await setup.getByRole("button", { name: "Start another setup", exact: true }).click();
      await expect(setup.getByRole("textbox", { name: "Project name", exact: true })).toHaveValue(
        "",
      );
      await expect(setup.getByRole("button", { name: "Web app", exact: false })).toBeVisible();
      expect(starts).toBe(1);
      expect(imports).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        device.width,
      );
    });
  });
}

for (const device of SETUP_VIEWPORT_DEVICES) {
  test.describe(`project preparation on ${device.name}`, () => {
    test.use({
      viewport: { width: device.width, height: device.height },
      hasTouch: device.hasTouch,
    });
    test("native setup shows retained tasks without an image producer and retries Preview only explicitly", async ({
      page,
      signIn,
    }) => {
      const fixture = await openImportedSetup(page, signIn);
      const retries: string[] = [];
      let inspections = 0;
      const rows = nativePreparationReadiness();
      await mockKabiroFunctions(page, {
        setup: {
          readiness: async () => rows,
          inspection: async () => null,
          inspect: async () => {
            inspections++;
            throw new Error("Opening readiness must not start inference");
          },
          retryTask: async (_actor, projectID, task) => {
            expect(projectID).toBe(fixture.projectID);
            retries.push(task);
            return rows;
          },
        },
      });
      await fixture.open();
      const preparation = page.getByRole("region", { name: "Project preparation", exact: true });
      await expect(preparation.getByRole("listitem")).toHaveCount(7);
      for (const label of [
        "Project configuration",
        "Development settings",
        "Preview settings",
        "Protected main branch",
        "Automatic repository updates",
        "Project Wiki",
        "Main Preview",
      ])
        await expect(preparation.getByRole("listitem").filter({ hasText: label })).toBeVisible();
      await expect(
        preparation.getByText(/image preparation|prebuilt image|normal startup/),
      ).toHaveCount(0);
      await expect(preparation.getByText(/Project preparation failed/)).toBeVisible();
      const retry = preparation.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toHaveCount(1);
      expect(retries).toEqual([]);
      expect(inspections).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        device.width,
      );
      await page.screenshot({
        path: `.kabiro/test-results/setup-actionable-status-${device.name}.png`,
      });
      if (device.hasTouch) await retry.tap();
      else {
        await retry.focus();
        await expect(retry).toBeFocused();
        await retry.press("Enter");
      }
      await expect.poll(() => retries).toEqual(["main-preview"]);
      await expect(retry).toBeEnabled();
      expect(inspections).toBe(0);
    });

    test("read-only recovery retains cached progress and never retries a task", async ({
      page,
      signIn,
    }) => {
      const fixture = await openImportedSetup(page, signIn);
      let reads = 0,
        writes = 0;
      const received = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const commandID = crypto.randomUUID();
      const operationID = crypto.randomUUID();
      await mockKabiroFunctions(page, {
        setup: {
          readiness: async () => {
            reads++;
            if (reads === 2) throw new CommandError("unavailable", "Owned read failure");
            if (reads === 3) {
              received.resolve();
              await release.promise;
            }
            return setupReadiness.parse([
              {
                task: "main-preview",
                state: reads === 1 ? "running" : "ready",
                commandID,
                operationID,
                failure: null,
              },
            ]);
          },
          inspection: async () => null,
          retryTask: async () => {
            writes++;
            throw new Error("Status retry must not retry work");
          },
          inspect: async () => {
            writes++;
            throw new Error("Status retry must not start inference");
          },
        },
      });
      try {
        await page.clock.install();
        await fixture.open();
        const preparation = page.getByRole("region", { name: "Project preparation", exact: true });
        await expect(preparation.getByRole("img", { name: "running", exact: true })).toBeVisible();
        await page.clock.fastForward(2500);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(preparation.getByRole("alert")).toContainText(
          "Preparation status is unavailable",
        );
        await expect(preparation.getByText("Main Preview", { exact: true })).toBeVisible();
        const retry = preparation.getByRole("button", {
          name: "Retry preparation status",
          exact: true,
        });
        await expect(retry).toBeVisible({ timeout: 2000 });
        await page.screenshot({
          path: `.kabiro/test-results/setup-status-read-retry-${device.name}.png`,
        });
        if (device.hasTouch) await retry.tap();
        else await retry.press("Enter");
        await received.promise;
        await expect(
          preparation.getByRole("button", { name: "Checking preparation status…", exact: true }),
        ).toBeDisabled();
        expect(writes).toBe(0);
        release.resolve();
        await expect(preparation.getByRole("alert")).toHaveCount(0);
        await expect(preparation.getByRole("img", { name: "ready", exact: true })).toBeVisible();
        expect(reads).toBe(3);
        expect(writes).toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          device.width,
        );
      } finally {
        release.resolve();
      }
    });
  });
}

test("an initial inspection read failure offers a read-only retry without starting inference", async ({
  page,
  signIn,
}) => {
  const fixture = await openImportedSetup(page, signIn);
  let [reads, writes, failReads] = [0, 0, true];
  await mockKabiroFunctions(page, {
    setup: {
      inspection: async () => {
        if (++reads && failReads) throw new CommandError("unavailable", "Controlled read failure");
        return null;
      },
      inspect: async () => {
        writes++;
        throw new Error("Read-only retry must never start inspection");
      },
    },
  });
  const panel = await fixture.open();
  await expect(panel.getByRole("alert")).toContainText("Project inspection is unavailable");
  await page.screenshot({ path: ".kabiro/test-results/setup-read-retry.png" });
  const readsBeforeRetry = reads;
  failReads = false;
  const inspectButton = panel.getByRole("button", { name: "Inspect project setup", exact: true });
  await panel.getByRole("button", { name: "Retry inspection status", exact: true }).click();
  await expect(inspectButton).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(reads).toBeGreaterThan(readsBeforeRetry);
  expect(writes).toBe(0);
});

test("an unconfirmed setup submission keeps its answers immutable and retries the same command explicitly", async ({
  page,
  signIn,
}) => {
  const fixture = await openImportedSetup(page, signIn);
  const inspection = portQuestionInspection(fixture.projectID);
  const submissions: unknown[] = [];
  const childID = crypto.randomUUID();
  await mockKabiroFunctions(page, {
    setup: {
      inspection: async () =>
        setupInspectionView.parse(
          submissions.length > 1
            ? { ...inspection, id: childID, state: "inspecting", output: null }
            : inspection,
        ),
      inspect: async (_actor, _project, id, continuation) => {
        submissions.push({ id, ...continuation });
        if (submissions.length === 1)
          throw new CommandError("unavailable", "Response could not be confirmed");
        return setupInspectionView.parse({
          ...inspection,
          id: childID,
          state: "inspecting",
          output: null,
        });
      },
    },
  });
  const panel = await fixture.open();
  const answer = panel.getByRole("textbox", {
    name: "Which port should the app use?",
    exact: true,
  });
  await answer.fill("3000");
  await panel.getByRole("button", { name: "Continue setup", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Response could not be confirmed");
  await expect(answer).toBeDisabled();
  await expect(answer).toHaveValue("3000");
  await expect(
    panel.getByText("Your submitted answers are retained.", { exact: false }),
  ).toBeVisible();
  await page.screenshot({ path: ".kabiro/test-results/setup-submission-recovery.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: ".kabiro/test-results/setup-submission-recovery-narrow.png" });
  await page.reload();
  await expect(answer).toBeDisabled();
  await expect(answer).toHaveValue("3000");
  await panel.getByRole("button", { name: "Retry submitted setup", exact: true }).click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(panel.getByText("Understanding your application…", { exact: true })).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Retry submitted setup", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: ".kabiro/test-results/setup-recovery-confirmed.png" });
});

test("a definite setup rejection refreshes state and allows an explicitly corrected submission", async ({
  page,
  signIn,
}) => {
  const fixture = await openImportedSetup(page, signIn);
  const inspection = portQuestionInspection(fixture.projectID);
  const submissions: Array<{ id: string; answers: { port: string } }> = [];
  await mockKabiroFunctions(page, {
    setup: {
      inspection: async () => setupInspectionView.parse(inspection),
      inspect: async (_actor, _project, id, continuation) => {
        submissions.push({ id, answers: { port: continuation?.answers?.["port"] ?? "" } });
        if (submissions.length === 1)
          throw new CommandError("conflict", "Review the current setup answers");
        return setupInspectionView.parse({ ...inspection, state: "superseded" });
      },
    },
  });
  const panel = await fixture.open();
  const answer = panel.getByRole("textbox", {
    name: "Which port should the app use?",
    exact: true,
  });
  await answer.fill("3000");
  await panel.getByRole("button", { name: "Continue setup", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Review the current setup answers");
  await expect(answer).toBeEnabled();
  await answer.fill("4000");
  await panel.getByRole("button", { name: "Continue setup", exact: true }).click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[0]?.answers.port).toBe("3000");
  expect(submissions[1]?.answers.port).toBe("4000");
  expect(submissions[1]?.id).not.toBe(submissions[0]?.id);
});

test("opening a created Project leaves setup without reading its disposed conditional props", async ({
  page,
  signIn,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack || error.message));
  const draft = {
    id: "6daa4e4a-9f20-4327-b76a-f1e7f403ba34",
    name: "Navigation regression",
    slug: "navigation-regression",
    kind: "starter",
    sourceURL: "",
    state: "created",
    projectID: "6daa4e4a-9f20-4327-b76a-f1e7f403ba35",
    commandID: "6daa4e4a-9f20-4327-b76a-f1e7f403ba36",
    failure: null,
  };
  await mockKabiroFunctions(page, {
    setup: {
      draft: async () => projectSetupView.parse(draft),
      reset: async () => null,
      readiness: async () => [],
    },
  });
  const setup = await openSetupDialog(page, signIn);
  await expect(page.getByRole("dialog").getByRole("heading", { name: draft.name })).toBeVisible();
  await setup.getByRole("button", { name: "Open project", exact: true }).click();
  expect(errors).toEqual([]);
  await expect(setup).toHaveCount(0, { timeout: 2000 });
});

test("an unconfirmed project creation becomes ready without a second button click", async ({
  page,
  signIn,
}) => {
  await mockUnavailableWorkspaceRuntime(page, "No runtime in this setup UI fixture");
  const setupID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  let created = false,
    creates = 0,
    statusChecks = 0,
    submitted = false;
  let fields = { name: "", slug: "", kind: "starter", sourceURL: "" };
  const activeView = (): ProjectSetupView =>
    projectSetupView.parse({
      id: setupID,
      ...fields,
      state: created ? "created" : "checking",
      projectID: created ? projectID : null,
      commandID: setupID,
      failure: !created ? "Repository setup needs a status check." : null,
    });
  await mockKabiroFunctions(page, {
    setup: {
      draft: async () => (submitted ? activeView() : null),
      create: async (_actor, { name, slug, kind, sourceURL }) => {
        creates++;
        submitted = true;
        fields = { name, slug, kind, sourceURL };
        return activeView();
      },
      check: async () => {
        statusChecks++;
        return activeView();
      },
      readiness: async () => [],
    },
  });
  const setup = await openSetupDialog(page, signIn);
  await setup.getByLabel("Project name", { exact: true }).fill("Observed project");
  await setup.getByLabel("Repository name", { exact: true }).fill("observed-project");
  // Browsers compile pattern attributes with the unicode-sets flag, where a bare hyphen in a class throws.
  const pattern = await setup
    .getByLabel("Repository name", { exact: true })
    .getAttribute("pattern");
  const repositoryName = new RegExp(`^(?:${pattern})$`, "v");
  expect(repositoryName.test("observed-project")).toBe(true);
  expect(repositoryName.test("Observed_Project")).toBe(false);
  await setup.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(setup.getByRole("button", { name: "Check setup", exact: true })).toBeVisible();
  created = true;
  await expect(setup.getByRole("button", { name: "Open project", exact: true })).toBeVisible({
    timeout: 10_000,
  });
  expect(creates).toBe(1);
  expect(statusChecks).toBe(0);
  await mkdir(".kabiro/test-results/project-setup-observation", { recursive: true });
  await page.screenshot({
    path: ".kabiro/test-results/project-setup-observation/ready-without-manual-check.png",
  });
});
