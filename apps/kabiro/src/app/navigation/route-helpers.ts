import {
  getDelivery,
  getProjectLifecycle,
  getProjectSystemTopology,
} from "../../platform/server-functions/coding";
import {
  getPlanningBoard,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getTicketDetail,
} from "../../platform/server-functions/planning";
import { queryKeys } from "../realtime/query-keys";
import type { PreloadStore } from "../realtime/reads";
import { isUuid } from "./params";

export const routeHead = (prefix?: string) => ({
  meta: [{ title: prefix ? `${prefix} · Kabiro` : "Kabiro" }],
});

export interface RoutePreloadContext {
  readonly preloads: PreloadStore;
  readonly sessionUserId: string | undefined;
}

const warmChunk = (load: () => Promise<unknown>) => {
  if (typeof window !== "undefined") void load().catch(() => {});
};

export function preloadProjectRoute(ctx: RoutePreloadContext, projectId: string): void {
  const userId = ctx.sessionUserId;
  if (!userId || !isUuid(projectId)) return;
  void ctx.preloads.preload(queryKeys.planningBoard(userId, projectId), (signal) =>
    getPlanningBoard({ signal, data: { projectId, activeLimit: 201, historyLimit: 51 } }),
  );
  void ctx.preloads.preload(queryKeys.lifecycle(projectId), (signal) =>
    getProjectLifecycle({ signal, data: projectId }),
  );
}

export function preloadWikiOutlineRoute(ctx: RoutePreloadContext, projectId: string): void {
  const userId = ctx.sessionUserId;
  if (!userId || !isUuid(projectId)) return;
  warmChunk(() => import("../../planning/knowledge/knowledge-workspace"));
  void ctx.preloads.preload(queryKeys.planningOutline(userId, projectId), (signal) =>
    getPlanningKnowledgeOutline({ signal, data: projectId }),
  );
}

export function preloadWikiPage(
  preloads: PreloadStore,
  userId: string | undefined,
  projectId: string,
  pageId: string,
): void {
  if (!userId || !isUuid(projectId) || !isUuid(pageId)) return;
  void preloads.preload(queryKeys.planningPage(userId, projectId, pageId), (signal) =>
    getPlanningKnowledgePage({ signal, data: { projectId, id: pageId } }),
  );
}

export function preloadTicket(
  preloads: PreloadStore,
  projectId: string,
  ticketId: string,
  changeId?: string,
): void {
  if (!isUuid(projectId) || !isUuid(ticketId)) return;
  warmChunk(() => import("../../planning/tickets/ticket-workspace"));
  void preloads.preload(queryKeys.ticketDetail(projectId, ticketId), (signal) =>
    getTicketDetail({ signal, data: ticketId }),
  );
  if (changeId)
    void preloads.preload(queryKeys.delivery(projectId, changeId), (signal) =>
      getDelivery({ signal, data: changeId }),
    );
}

export function preloadSystemStudioRoute(ctx: RoutePreloadContext, projectId: string): void {
  if (!ctx.sessionUserId || !isUuid(projectId)) return;
  warmChunk(() => import("../../coding/system-topology/system-studio-workspace"));
  void ctx.preloads.preload(queryKeys.systemStudio(projectId), (signal) =>
    getProjectSystemTopology({ signal, data: { projectId, options: { includeRepo: true } } }),
  );
}

export function preloadSettingsRoute(ctx: RoutePreloadContext): void {
  if (!ctx.sessionUserId) return;
  warmChunk(() => import("../desktop/settings-workspace"));
}
