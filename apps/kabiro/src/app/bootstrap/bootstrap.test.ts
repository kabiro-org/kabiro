import { expect, mock, test } from "bun:test";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import { createBootstrapService } from "./service";

const baseOptions = {
  policy: () => ({ companySignIn: false, sessionDays: 7 }),
  forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
  modelAvailability: async () => false,
};

const sampleProjects: PlanningProjectsSnapshot = {
  projects: [
    {
      id: "11111111-1111-4111-8111-111111111111",
      slug: "coastal-studio",
      name: "Coastal Studio",
      repositoryUrl: "https://forge.test/o/coastal-studio.git",
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdAt: 1000,
      updatedAt: 1000,
      desktopBackgroundKey: "seaport-at-sunrise",
    },
  ],
  memberships: [],
};

const sampleBoard: PlanningProjectBoardSnapshot = {
  activeTickets: [],
  historyTickets: [],
  prerequisiteTickets: [],
  epics: [],
  dependencies: [],
};

test("Bootstrap projects public session fields and attachment limits", async () => {
  const availability = mock(async () => true);
  const service = createBootstrapService({
    ...baseOptions,
    modelAvailability: availability,
  });
  expect((await service.get(null)).session).toBeNull();
  const authed = await service.get({
    user: {
      id: "request-user",
      name: "Owned",
      email: "owned@fixture.test",
      privateField: "hidden",
    },
    session: { token: "private-session-token", id: "native-session" },
    systemManager: true,
  });
  expect(authed.session).toEqual({
    user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
    systemManager: true,
  });
  expect(JSON.stringify(authed)).not.toContain("private-session-token");
  expect(JSON.stringify(authed)).not.toContain("privateField");
  expect(availability).toHaveBeenCalledTimes(2);
  expect(authed.attachmentLimits.fileBytes).toBeGreaterThan(0);
  expect(authed.attachmentLimits.messageBytes).toBeGreaterThan(0);
  expect(typeof authed.attachmentLimits.configured).toBe("boolean");
  expect("initialProjects" in authed).toBe(false);
  expect("initialBoard" in authed).toBe(false);
});

test.each([
  [
    "authenticated session with initial planning data",
    {
      user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
      systemManager: true,
    },
    async () => ({
      initialProjects: sampleProjects,
      initialBoard: { projectId: "11111111-1111-4111-8111-111111111111", board: sampleBoard },
    }),
    { calls: 1, hasProjects: true, hasBoard: true },
  ],
  [
    "anonymous session skips initial planning read",
    null,
    async () => ({
      initialProjects: sampleProjects,
      initialBoard: { projectId: "11111111-1111-4111-8111-111111111111", board: sampleBoard },
    }),
    { calls: 0, hasProjects: false, hasBoard: false },
  ],
  [
    "failing initial planning read degrades gracefully",
    {
      user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
      systemManager: false,
    },
    async () => {
      throw new Error("DB transient failure");
    },
    { calls: 1, hasProjects: false, hasBoard: false },
  ],
])("Bootstrap initial planning preload: %s", async (_label, rawSession, loader, expected) => {
  const readInitialPlanning = mock(loader);
  const service = createBootstrapService({
    ...baseOptions,
    readInitialPlanning,
  });
  const result = await service.get(rawSession);
  expect(readInitialPlanning).toHaveBeenCalledTimes(expected.calls);
  expect(Boolean(result.initialProjects)).toBe(expected.hasProjects);
  expect(Boolean(result.initialBoard)).toBe(expected.hasBoard);
  if (expected.hasProjects) expect(result.initialProjects).toEqual(sampleProjects);
  if (expected.hasBoard) {
    expect(result.initialBoard).toEqual({
      projectId: "11111111-1111-4111-8111-111111111111",
      board: sampleBoard,
    });
  }
});

test("PlanningProvider hydrates initialProjects and initialBoard synchronously without mount double-fetch", async () => {
  const planningStorePath = new URL("../realtime/planning-state.tsx", import.meta.url).pathname;
  const readsPath = new URL("../realtime/reads.tsx", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
        import assert from "node:assert/strict";
        import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
        import { PlanningProvider, usePlanning } from ${JSON.stringify(planningStorePath)};
        import { KabiroReadProvider } from ${JSON.stringify(readsPath)};

        globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };

        const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const PROJ_A = "11111111-1111-4111-8111-111111111111";
        const T1 = "33333333-3333-4333-8333-333333333333";

        const initialProjects = {
          projects: [{
            id: PROJ_A, slug: "coastal-studio", name: "Coastal Studio",
            repositoryUrl: "https://forge.test/o/coastal-studio.git",
            defaultBranch: "main", actorTemplatePath: ".kabiro/actor-template.json",
            createdAt: 1000, updatedAt: 1000, desktopBackgroundKey: "seaport-at-sunrise",
          }],
          memberships: [],
        };
        const ticket = {
          id: T1, projectId: PROJ_A, title: "SSR Ticket", description: "", state: "inbox",
          version: 1, createdBy: USER, createdAt: 1000, updatedAt: 1000, epicId: null,
          trashedAt: null, trashStopPending: false, trashError: null, convertedToEpicId: null,
          responsibleUserId: null, approvedRequirementRevisionId: null,
          approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
          requirementApprovedAt: null,
        };
        const initialBoard = {
          projectId: PROJ_A,
          board: {
            activeTickets: [ticket],
            historyTickets: [],
            prerequisiteTickets: [],
            epics: [],
            dependencies: [],
          },
        };

        let projectFetches = 0;
        let boardFetches = 0;
        const transport = {
          listProjects: async () => { projectFetches++; return initialProjects; },
          getProjectBoard: async () => { boardFetches++; return initialBoard.board; },
          listTrashTickets: async () => ({ tickets: [] }),
          listKnowledgeOutline: async () => ({ pages: [] }),
          getKnowledgePage: async () => null,
        };

        let ctx;
        const dispose = createRoot((end) => {
          const [projectId, setProjectId] = createSignal(undefined);
          const provided = KabiroReadProvider({
            userId: USER,
            get children() {
              return PlanningProvider({
                userId: USER,
                transport,
                initialProjects,
                initialBoard,
                get children() {
                  const client = usePlanning();
                  const { projects } = client.useProjects();
                  const board = client.useBoard(() =>
                    projectId() ? { projectId: projectId(), activeLimit: 201, historyLimit: 51 } : null
                  );
                  ctx = { projects, board, setProjectId };
                  return null;
                },
              });
            },
          });
          createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
          return end;
        });
        flush();

        try {
          // Projects are synchronously hydrated at t=0 with zero network fetch.
          assert.deepEqual(untrack(ctx.projects.data)?.map((p) => p.id), [PROJ_A]);
          assert.equal(untrack(ctx.projects.loading), false);

          // Selecting the seeded primary project hydrates board synchronously with zero network fetch.
          ctx.setProjectId(PROJ_A);
          flush();
          await Bun.sleep(15);
          flush();

          assert.deepEqual(untrack(ctx.board.tickets.data)?.map((t) => t.id), [T1]);
          assert.equal(untrack(ctx.board.tickets.loading), false);
          assert.equal(projectFetches, 0);
          assert.equal(boardFetches, 0);

          // Explicit retry bypasses the consumed fresh seed and hits transport.
          ctx.projects.retry();
          ctx.board.tickets.retry();
          await Bun.sleep(15);
          flush();
          assert.equal(projectFetches, 1);
          assert.equal(boardFetches, 1);
        } finally {
          dispose();
        }
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
});
