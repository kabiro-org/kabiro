import { type Accessor, type StoreSetter, snapshot, untrack } from "solid-js";
import { movePageOrder } from "#domain/knowledge";
import {
  knowledgePageIconInput,
  moveKnowledgePageInput,
  type PlanningKnowledgeOutlineSnapshot,
  type PlanningKnowledgePage,
} from "../../planning/board/contracts";
import {
  collectPageOrderSnapshots,
  type KnowledgeIconValue,
  type PageOrderSnapshot,
  type PlanningMutators,
  type PlanningTransport,
  runOptimisticMutation,
} from "./planning-types";

export interface PlanningKnowledgeMutatorDeps {
  readonly transport: () => PlanningTransport;
  readonly onUnauthorized: () => void;
  readonly outlineStore: PlanningKnowledgeOutlineSnapshot;
  readonly setOutlineStore: StoreSetter<PlanningKnowledgeOutlineSnapshot>;
  readonly pageStore: { page: PlanningKnowledgePage | undefined };
  readonly setPageStore: StoreSetter<{ page: PlanningKnowledgePage | undefined }>;
  readonly activeOutlineProjectId: Accessor<string | null>;
  readonly pageCache: Map<string, PlanningKnowledgePage>;
  readonly requestKnowledgeRefresh: (projectId: string) => void;
  readonly persistCurrentOutlineSnapshot: (projectId: string) => void;
  readonly beginKnowledgeMutation: (projectId: string) => void;
  readonly finishKnowledgeMutation: (projectId: string) => void;
}

export function createPlanningKnowledgeMutators(
  deps: PlanningKnowledgeMutatorDeps,
): PlanningMutators["knowledge"] {
  const {
    transport,
    onUnauthorized,
    outlineStore,
    setOutlineStore,
    pageStore,
    setPageStore,
    activeOutlineProjectId,
    pageCache,
    requestKnowledgeRefresh,
    persistCurrentOutlineSnapshot,
    beginKnowledgeMutation,
    finishKnowledgeMutation,
  } = deps;

  function applyKnowledgeMovePatch(
    order: readonly string[],
    parentId: string | null,
    changed: readonly PageOrderSnapshot[],
  ) {
    if (changed.length === 0) return;
    const byId = new Map(changed.map((entry) => [entry.id, entry]));
    setOutlineStore((draft) => {
      for (const [sortOrder, id] of order.entries()) {
        const entry = byId.get(id);
        if (!entry) continue;
        const row = draft.pages.find((item) => item.id === id);
        if (row) {
          row.parentId = parentId;
          row.sortOrder = sortOrder;
          row.version = entry.bumpedVersion;
        }
      }
    });
    const openPage = untrack(() => pageStore.page);
    const openEntry = openPage ? byId.get(openPage.id) : undefined;
    if (!openPage || !openEntry) return;
    const newSortOrder = order.indexOf(openPage.id);
    setPageStore((draft) => {
      if (draft.page?.id !== openEntry.id) return;
      draft.page.parentId = parentId;
      if (newSortOrder >= 0) draft.page.sortOrder = newSortOrder;
      draft.page.version = openEntry.bumpedVersion;
    });
  }

  function rollbackKnowledgeMovePatch(projectId: string, changed: readonly PageOrderSnapshot[]) {
    if (changed.length === 0 || untrack(activeOutlineProjectId) !== projectId) return;
    const byId = new Map(changed.map((entry) => [entry.id, entry]));
    setOutlineStore((draft) => {
      for (const row of draft.pages) {
        const prev = byId.get(row.id);
        if (prev && row.version === prev.bumpedVersion) {
          row.parentId = prev.parentId;
          row.sortOrder = prev.sortOrder;
          row.version = prev.version;
        }
      }
    });
    const openPage = untrack(() => pageStore.page);
    const prev = openPage ? byId.get(openPage.id) : undefined;
    if (!openPage || !prev || openPage.version !== prev.bumpedVersion) return;
    setPageStore((draft) => {
      if (draft.page?.id !== prev.id) return;
      draft.page.parentId = prev.parentId;
      draft.page.sortOrder = prev.sortOrder;
      draft.page.version = prev.version;
    });
  }

  function confirmKnowledgeMoveResult(
    projectId: string,
    result: { pageId: string; parentId: string | null; version: number },
  ) {
    if (untrack(activeOutlineProjectId) === projectId) {
      setOutlineStore((draft) => {
        const row = draft.pages.find((item) => item.id === result.pageId);
        if (row) {
          row.parentId = result.parentId;
          row.version = result.version;
        }
      });
      persistCurrentOutlineSnapshot(projectId);
    }
    if (untrack(() => pageStore.page?.id) === result.pageId) {
      setPageStore((draft) => {
        if (draft.page) {
          draft.page.parentId = result.parentId;
          draft.page.version = result.version;
        }
      });
    }
    requestKnowledgeRefresh(projectId);
  }

  function confirmKnowledgeIconResult(
    projectId: string,
    pageId: string,
    result: { pageId: string; icon: KnowledgeIconValue; version: number },
  ) {
    if (untrack(activeOutlineProjectId) === projectId) {
      setOutlineStore((draft) => {
        const row = draft.pages.find((item) => item.id === result.pageId);
        if (row) {
          row.icon = result.icon;
          row.version = result.version;
        }
      });
      persistCurrentOutlineSnapshot(projectId);
    }
    if (untrack(() => pageStore.page?.id) === result.pageId) {
      setPageStore((draft) => {
        if (draft.page) {
          draft.page.icon = result.icon;
          draft.page.version = result.version;
        }
      });
      const updatedOpen = untrack(() => pageStore.page);
      if (updatedOpen) {
        pageCache.set(`${projectId}:${pageId}`, structuredClone(snapshot(updatedOpen)));
      }
    }
  }

  function rollbackKnowledgeIconPatch(
    projectId: string,
    pageId: string,
    nextVersion: number,
    previousOutline: { icon: KnowledgeIconValue; version: number } | undefined,
    previousOpen: { icon: KnowledgeIconValue; version: number } | undefined,
  ) {
    if (previousOutline && untrack(activeOutlineProjectId) === projectId) {
      setOutlineStore((draft) => {
        const row = draft.pages.find((item) => item.id === pageId);
        if (row && row.version === nextVersion) {
          row.icon = previousOutline.icon;
          row.version = previousOutline.version;
        }
      });
    }
    if (previousOpen && untrack(() => pageStore.page?.id) === pageId) {
      setPageStore((draft) => {
        if (draft.page && draft.page.version === nextVersion) {
          draft.page.icon = previousOpen.icon;
          draft.page.version = previousOpen.version;
        }
      });
    }
  }

  return {
    move(rawInput) {
      return runOptimisticMutation({
        schema: moveKnowledgePageInput,
        input: rawInput,
        onUnauthorized,
        begin: (args) => beginKnowledgeMutation(args.projectId),
        finish: (args) => finishKnowledgeMutation(args.projectId),
        optimistic(args) {
          if (untrack(activeOutlineProjectId) !== args.projectId) return [];
          const currentPages = untrack(() => snapshot(outlineStore.pages));
          const order = movePageOrder(currentPages, args.pageId, args.parentId, args.beforeId);
          const changedSnapshots = collectPageOrderSnapshots(currentPages, order, args.parentId);
          applyKnowledgeMovePatch(order, args.parentId, changedSnapshots);
          return changedSnapshots;
        },
        execute: (args) => transport().moveKnowledgePage(args),
        commit: (args, result) => confirmKnowledgeMoveResult(args.projectId, result),
        rollback: (args, changedSnapshots) =>
          rollbackKnowledgeMovePatch(args.projectId, changedSnapshots),
      });
    },

    setIcon(rawInput) {
      return runOptimisticMutation({
        schema: knowledgePageIconInput,
        input: rawInput,
        onUnauthorized,
        begin: (args) => beginKnowledgeMutation(args.projectId),
        finish: (args) => finishKnowledgeMutation(args.projectId),
        optimistic(args) {
          const nextVersion = args.expectedVersion + 1;
          let previousOutline: { icon: KnowledgeIconValue; version: number } | undefined;
          let previousOpen: { icon: KnowledgeIconValue; version: number } | undefined;

          if (untrack(activeOutlineProjectId) === args.projectId) {
            const outlineRow = untrack(() =>
              outlineStore.pages.find((item) => item.id === args.pageId),
            );
            if (outlineRow && outlineRow.icon !== args.icon) {
              previousOutline = { icon: outlineRow.icon, version: outlineRow.version };
              setOutlineStore((draft) => {
                const row = draft.pages.find((item) => item.id === args.pageId);
                if (row) {
                  row.icon = args.icon;
                  row.version = nextVersion;
                }
              });
            }
          }
          const currentPage = untrack(() => pageStore.page);
          if (
            currentPage &&
            currentPage.projectId === args.projectId &&
            currentPage.id === args.pageId &&
            currentPage.icon !== args.icon
          ) {
            previousOpen = { icon: currentPage.icon, version: currentPage.version };
            setPageStore((draft) => {
              if (draft.page && draft.page.id === args.pageId) {
                draft.page.icon = args.icon;
                draft.page.version = nextVersion;
              }
            });
          }
          return { nextVersion, previousOutline, previousOpen };
        },
        execute: (args) => transport().setKnowledgePageIcon(args),
        commit: (args, result) => confirmKnowledgeIconResult(args.projectId, args.pageId, result),
        rollback: (args, { nextVersion, previousOutline, previousOpen }) =>
          rollbackKnowledgeIconPatch(
            args.projectId,
            args.pageId,
            nextVersion,
            previousOutline,
            previousOpen,
          ),
      });
    },
  };
}
