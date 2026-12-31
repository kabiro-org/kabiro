import { configuredAttachmentLimits } from "../../planning/attachments/api";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import type { Session } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import { configuredPreviewDomain } from "../../shared/runtime-origins";
import { parseProjectIDFromPath } from "../navigation/params";
import type { Bootstrap, BootstrapInitialBoard, BootstrapRouteContext } from "./contracts";

export interface InitialPlanningBootstrap {
  readonly initialProjects?: PlanningProjectsSnapshot | undefined;
  readonly initialBoard?: BootstrapInitialBoard | undefined;
}

const SKIP_BOARD_PATH_PATTERN =
  /^\/(?:settings|projects\/[^/]+\/(?:wiki|system|settings|trash|ide|preview))(?:\/|$)/;

function parseBootstrapRoute(pathname?: string): BootstrapRouteContext {
  if (!pathname) return {};
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  if (SKIP_BOARD_PATH_PATTERN.test(cleanPath)) return { pathname: cleanPath, skipBoard: true };
  const projectId = parseProjectIDFromPath(cleanPath, true);
  return projectId ? { pathname: cleanPath, projectId } : { pathname: cleanPath };
}

export function createInitialPlanningReader(planning: {
  listProjects(userID: string): Promise<PlanningProjectsSnapshot>;
  getProjectBoard(userID: string, projectID: string): Promise<PlanningProjectBoardSnapshot>;
}): (userID: string, route?: BootstrapRouteContext) => Promise<InitialPlanningBootstrap> {
  return async (userID, route) => {
    if (route?.skipBoard) return { initialProjects: await planning.listProjects(userID) };
    if (route?.projectId) {
      const targetId = route.projectId;
      const [initialProjects, board] = await Promise.all([
        planning.listProjects(userID),
        planning.getProjectBoard(userID, targetId).catch(() => undefined),
      ]);
      return {
        initialProjects,
        ...(board && initialProjects.projects.some((p) => p.id === targetId)
          ? { initialBoard: { projectId: targetId, board } }
          : {}),
      };
    }
    const initialProjects = await planning.listProjects(userID);
    const primary = initialProjects.projects[0];
    const board = primary
      ? await planning.getProjectBoard(userID, primary.id).catch(() => undefined)
      : undefined;
    return {
      initialProjects,
      ...(primary && board ? { initialBoard: { projectId: primary.id, board } } : {}),
    };
  };
}

function projectPublicSession(raw: unknown): Session | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as {
    user?: { id?: unknown; name?: unknown; email?: unknown; image?: unknown };
    systemManager?: unknown;
  };
  if (
    typeof r.user?.id !== "string" ||
    typeof r.user.name !== "string" ||
    typeof r.user.email !== "string"
  )
    return null;
  return {
    user: {
      id: r.user.id,
      name: r.user.name,
      email: r.user.email,
      ...(r.user.image === null || typeof r.user.image === "string" ? { image: r.user.image } : {}),
    },
    systemManager: r.systemManager === true,
  };
}

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
  personalSandboxEnabled?(): Promise<boolean>;
  readInitialPlanning?(
    userID: string,
    route?: BootstrapRouteContext,
  ): Promise<InitialPlanningBootstrap | undefined>;
}) {
  return {
    modelAvailability: options.modelAvailability,
    async get(rawSession: unknown, route?: BootstrapRouteContext): Promise<Bootstrap> {
      const session = projectPublicSession(rawSession);
      if (!session)
        return {
          session: null,
          identity: options.policy(),
          modelRelayConfigured: false,
          attachmentLimits: { fileBytes: 0, messageBytes: 0, configured: false },
        };
      const resolvedRoute: BootstrapRouteContext | undefined = route
        ? {
            ...(route.pathname !== undefined ? parseBootstrapRoute(route.pathname) : {}),
            ...(route.projectId !== undefined ? { projectId: route.projectId } : {}),
            ...(route.skipBoard !== undefined ? { skipBoard: route.skipBoard } : {}),
          }
        : undefined;
      const [modelRelayConfigured, personalSandboxEnabled, initialPlanning] = await Promise.all([
        options.modelAvailability(),
        options.personalSandboxEnabled
          ? options.personalSandboxEnabled().catch(() => true)
          : Promise.resolve(true),
        session && options.readInitialPlanning
          ? options.readInitialPlanning(session.user.id, resolvedRoute).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const previewDomain = configuredPreviewDomain();
      return {
        session,
        identity: options.policy(),
        forgeOrigins: options.forgeOrigins,
        ...(previewDomain ? { previewDomain } : {}),
        modelRelayConfigured,
        personalSandboxEnabled,
        attachmentLimits: {
          ...configuredAttachmentLimits(),
          configured: objectStorageConfigured(),
        },
        ...(initialPlanning?.initialProjects
          ? { initialProjects: initialPlanning.initialProjects }
          : {}),
        ...(initialPlanning?.initialBoard ? { initialBoard: initialPlanning.initialBoard } : {}),
      };
    },
  };
}
