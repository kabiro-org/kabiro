import { expect, test } from "bun:test";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import { createBootstrapService, createInitialPlanningReader } from "./service";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_UNAUTHORIZED = "99999999-9999-4999-8999-999999999999";

const sampleProjects: PlanningProjectsSnapshot = {
  projects: [
    {
      id: PROJECT_A,
      slug: "coastal-studio",
      name: "Coastal Studio",
      repositoryUrl: "https://forge.test/o/coastal-studio.git",
      defaultBranch: "main",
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

test("Bootstrap strips private session fields and guards route-aware board preload", async () => {
  const boardCalls: string[] = [];
  const service = createBootstrapService({
    policy: () => ({ companySignIn: false, sessionDays: 7 }),
    forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
    modelAvailability: async () => true,
    readInitialPlanning: createInitialPlanningReader({
      listProjects: async () => sampleProjects,
      getProjectBoard: async (_userID, projectID) => {
        boardCalls.push(projectID);
        return sampleBoard;
      },
    }),
  });

  expect(await service.get(null)).toEqual({
    session: null,
    identity: { companySignIn: false, sessionDays: 7 },
    modelRelayConfigured: false,
    attachmentLimits: { fileBytes: 0, messageBytes: 0, configured: false },
  });
  expect(boardCalls).toEqual([]);

  const rawSession = {
    user: {
      id: "request-user",
      name: "Owned",
      email: "owned@fixture.test",
      privateField: "hidden",
    },
    session: { token: "private-session-token", id: "native-session" },
    systemManager: true,
  };
  const authed = await service.get(rawSession, { pathname: "/settings" });
  expect(authed.session).toEqual({
    user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
    systemManager: true,
  });
  expect(JSON.stringify(authed)).not.toMatch(/private-session-token|privateField/);
  expect(authed.initialBoard).toBeUndefined();
  expect(boardCalls).toEqual([]);

  const unauth = await service.get(rawSession, { pathname: `/projects/${PROJECT_UNAUTHORIZED}` });
  expect(unauth.initialBoard).toBeUndefined();
  const root = await service.get(rawSession, { pathname: "/" });
  expect(root.initialBoard?.projectId).toBe(PROJECT_A);
});
