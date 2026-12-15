import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { configuredAttachmentLimits } from "../../planning/attachments/api";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import { sessionSchema } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import {
  type Bootstrap,
  type BootstrapInitialBoard,
  type BootstrapRouteContext,
  bootstrapSchema,
} from "./contracts";

export interface InitialPlanningBootstrap {
  readonly initialProjects?: PlanningProjectsSnapshot | undefined;
  readonly initialBoard?: BootstrapInitialBoard | undefined;
}

const SKIP_BOARD_PATH_PATTERN = /^\/(?:settings|inbox)(?:\/|$)/;
const PROJECT_PATH_PATTERN = /^\/projects\/([^/?#]+)/;

function parseBootstrapRoute(pathname?: string): BootstrapRouteContext {
  if (!pathname) return {};
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  if (SKIP_BOARD_PATH_PATTERN.test(cleanPath)) {
    return { pathname: cleanPath, skipBoard: true };
  }
  const match = PROJECT_PATH_PATTERN.exec(cleanPath);
  if (match?.[1]) {
    let candidate = match[1];
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return { pathname: cleanPath };
    }
    const parsed = z.uuid().safeParse(candidate);
    if (parsed.success) {
      return { pathname: cleanPath, projectId: parsed.data };
    }
  }
  return { pathname: cleanPath };
}

export function createInitialPlanningReader(planning: {
  listProjects(userID: string): Promise<PlanningProjectsSnapshot>;
  getProjectBoard(userID: string, projectID: string): Promise<PlanningProjectBoardSnapshot>;
}): (userID: string, route?: BootstrapRouteContext) => Promise<InitialPlanningBootstrap> {
  return async (userID, route) => {
    if (route?.skipBoard) {
      const initialProjects = await planning.listProjects(userID);
      return { initialProjects };
    }
    if (route?.projectId) {
      const targetProjectId = route.projectId;
      const [initialProjects, board] = await Promise.all([
        planning.listProjects(userID),
        planning.getProjectBoard(userID, targetProjectId).catch(() => undefined),
      ]);
      return {
        initialProjects,
        ...(board && initialProjects.projects.some((project) => project.id === targetProjectId)
          ? { initialBoard: { projectId: targetProjectId, board } }
          : {}),
      };
    }
    const initialProjects = await planning.listProjects(userID);
    const primaryProject = initialProjects.projects[0];
    const board = primaryProject
      ? await planning.getProjectBoard(userID, primaryProject.id).catch(() => undefined)
      : undefined;
    return {
      initialProjects,
      ...(primaryProject && board ? { initialBoard: { projectId: primaryProject.id, board } } : {}),
    };
  };
}

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
  readInitialPlanning?(
    userID: string,
    route?: BootstrapRouteContext,
  ): Promise<InitialPlanningBootstrap | undefined>;
}) {
  const routeStore = new AsyncLocalStorage<BootstrapRouteContext | undefined>();
  return {
    modelAvailability: options.modelAvailability,
    withRoute<T>(route: BootstrapRouteContext | undefined, run: () => T): T {
      return routeStore.run(route, run);
    },
    async get(rawSession: unknown, route?: BootstrapRouteContext): Promise<Bootstrap> {
      // Auth's internal session contains tokens and expiry metadata. The UI
      // receives only this public projection, not the auth SDK's native object.
      const session = sessionSchema.nullable().parse(rawSession);
      const rawRoute = route ?? routeStore.getStore();
      const resolvedRoute: BootstrapRouteContext | undefined = rawRoute
        ? {
            ...(rawRoute.pathname !== undefined ? parseBootstrapRoute(rawRoute.pathname) : {}),
            ...(rawRoute.projectId !== undefined ? { projectId: rawRoute.projectId } : {}),
            ...(rawRoute.skipBoard !== undefined ? { skipBoard: rawRoute.skipBoard } : {}),
          }
        : undefined;
      const [modelRelayConfigured, initialPlanning] = await Promise.all([
        options.modelAvailability(),
        session && options.readInitialPlanning
          ? options.readInitialPlanning(session.user.id, resolvedRoute).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const base = bootstrapSchema.parse({
        session,
        identity: options.policy(),
        forgeOrigins: options.forgeOrigins,
        modelRelayConfigured,
        attachmentLimits: {
          ...configuredAttachmentLimits(),
          configured: objectStorageConfigured(),
        },
      });
      return {
        ...base,
        ...(initialPlanning?.initialProjects
          ? { initialProjects: initialPlanning.initialProjects }
          : {}),
        ...(initialPlanning?.initialBoard ? { initialBoard: initialPlanning.initialBoard } : {}),
      };
    },
  };
}
