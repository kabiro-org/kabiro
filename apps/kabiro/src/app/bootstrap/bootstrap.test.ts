import { expect, mock, test } from "bun:test";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import { createBootstrapService, createInitialPlanningReader } from "./service";

const baseOptions = {
  policy: () => ({ companySignIn: false, sessionDays: 7 }),
  forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
  modelAvailability: async () => false,
};

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";
const PROJECT_UNAUTHORIZED = "99999999-9999-4999-8999-999999999999";

const sampleProjects: PlanningProjectsSnapshot = {
  projects: [
    {
      id: PROJECT_A,
      slug: "coastal-studio",
      name: "Coastal Studio",
      repositoryUrl: "https://forge.test/o/coastal-studio.git",
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdAt: 1000,
      updatedAt: 1000,
      desktopBackgroundKey: "seaport-at-sunrise",
    },
    {
      id: PROJECT_B,
      slug: "harbor-app",
      name: "Harbor App",
      repositoryUrl: "https://forge.test/o/harbor-app.git",
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdAt: 2000,
      updatedAt: 2000,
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

test("seedBootstrapPlanningCache hydrates planning queries synchronously without mount double-fetch", async () => {
  const planningQueriesPath = new URL("../realtime/planning-queries.ts", import.meta.url).pathname;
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
        import { seedBootstrapPlanningCache } from ${JSON.stringify(planningQueriesPath)};
        import { createLiveQuery, KabiroReadProvider, SYSTEM_SCOPE_PROJECT_ID, toPlanningResult } from ${JSON.stringify(readsPath)};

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
        seedBootstrapPlanningCache(USER, initialProjects, initialBoard);

        let ctx;
        const dispose = createRoot((end) => {
          const [projectId, setProjectId] = createSignal(undefined);
          const provided = KabiroReadProvider({
            userId: USER,
            get children() {
              const pq = createLiveQuery({
                scope: () => SYSTEM_SCOPE_PROJECT_ID,
                readSource: () => ({ projectId: SYSTEM_SCOPE_PROJECT_ID, scope: "projects", resourceId: SYSTEM_SCOPE_PROJECT_ID }),
                staleCacheKey: () => "planning:projects:" + USER,
                fetch: async () => { projectFetches++; return initialProjects; },
                fallbackError: "err",
              });
              const bq = createLiveQuery({
                scope: () => (projectId() ? { projectId: projectId(), activeLimit: 201, historyLimit: 51 } : undefined),
                readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
                staleCacheKey: (t) => "planning:board:" + USER + ":" + t.projectId,
                fetch: async () => { boardFetches++; return initialBoard.board; },
                fallbackError: "err",
              });
              ctx = {
                projects: toPlanningResult(pq, () => true, (s) => s.projects),
                board: { tickets: toPlanningResult(bq, () => Boolean(projectId()), (s) => s.activeTickets) },
                setProjectId,
              };
              return null;
            },
          });
          createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
          return end;
        });
        flush();

        try {
          assert.deepEqual(untrack(ctx.projects.data)?.map((p) => p.id), [PROJ_A]);
          assert.equal(untrack(ctx.projects.loading), false);

          ctx.setProjectId(PROJ_A);
          flush();
          await Bun.sleep(15);
          flush();

          assert.deepEqual(untrack(ctx.board.tickets.data)?.map((t) => t.id), [T1]);
          assert.equal(untrack(ctx.board.tickets.loading), false);
          assert.equal(projectFetches, 0);
          assert.equal(boardFetches, 0);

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

test.each([
  {
    name: "/settings skips getProjectBoard",
    pathname: "/settings",
    expectedBoardProjectId: undefined,
    expectedBoardCalls: [] as string[],
    expectParallel: false,
  },
  {
    name: "/inbox skips getProjectBoard",
    pathname: "/inbox",
    expectedBoardProjectId: undefined,
    expectedBoardCalls: [] as string[],
    expectParallel: false,
  },
  {
    name: "/projects/<B> loads projects, target board, and modelAvailability in parallel",
    pathname: `/projects/${PROJECT_B}`,
    expectedBoardProjectId: PROJECT_B,
    expectedBoardCalls: [PROJECT_B],
    expectParallel: true,
  },
  {
    name: "/projects/<B>/tickets/<id> loads target board in parallel",
    pathname: `/projects/${PROJECT_B}/tickets/33333333-3333-4333-8333-333333333333`,
    expectedBoardProjectId: PROJECT_B,
    expectedBoardCalls: [PROJECT_B],
    expectParallel: true,
  },
  {
    name: "/ falls back to first project board",
    pathname: "/",
    expectedBoardProjectId: PROJECT_A,
    expectedBoardCalls: [PROJECT_A],
    expectParallel: false,
  },
  {
    name: "omitted route falls back to first project board",
    pathname: undefined,
    expectedBoardProjectId: PROJECT_A,
    expectedBoardCalls: [PROJECT_A],
    expectParallel: false,
  },
  {
    name: "/projects/<unauthorized> omits initialBoard cleanly",
    pathname: `/projects/${PROJECT_UNAUTHORIZED}`,
    expectedBoardProjectId: undefined,
    expectedBoardCalls: [PROJECT_UNAUTHORIZED],
    expectParallel: true,
  },
  {
    name: "/projects/<non-uuid> falls back without passing invalid id",
    pathname: "/projects/not-a-uuid",
    expectedBoardProjectId: PROJECT_A,
    expectedBoardCalls: [PROJECT_A],
    expectParallel: false,
  },
])(
  "Bootstrap route-aware planning preload: $name",
  async ({ pathname, expectedBoardProjectId, expectedBoardCalls, expectParallel }) => {
    let inFlight = 0;
    let maxInFlight = 0;
    const boardCalls: string[] = [];
    const track = async <T>(work: () => Promise<T>): Promise<T> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(10);
      try {
        return await work();
      } finally {
        inFlight -= 1;
      }
    };
    const planning = {
      listProjects: () => track(async () => sampleProjects),
      getProjectBoard: (_userID: string, projectID: string) =>
        track(async () => {
          boardCalls.push(projectID);
          if (projectID === PROJECT_UNAUTHORIZED) throw new Error("forbidden");
          return sampleBoard;
        }),
    };
    const service = createBootstrapService({
      ...baseOptions,
      modelAvailability: () => track(async () => true),
      readInitialPlanning: createInitialPlanningReader(planning),
    });
    const session = {
      user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
      systemManager: true,
    };

    const result =
      pathname !== undefined
        ? await service.withRoute({ pathname }, () => service.get(session))
        : await service.get(session);

    expect(result.initialProjects).toEqual(sampleProjects);
    expect(boardCalls).toEqual([...expectedBoardCalls]);
    expect(result.initialBoard?.projectId).toBe(expectedBoardProjectId);
    if (expectParallel) expect(maxInFlight).toBe(3);
  },
);
