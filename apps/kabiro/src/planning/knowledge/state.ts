import { type Accessor, createMemo, createSignal, onCleanup } from "solid-js";
import { queryKeys } from "../../app/realtime/query-keys";
import {
  createAsyncRead,
  createKeyedListProjection,
  toPlanningResult,
} from "../../app/realtime/reads";
import {
  archiveKnowledgePage,
  generateKnowledge,
  getKnowledgeGeneration,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getRepositoryDocument,
  getRepositoryDocuments,
  saveKnowledgePage,
  searchKnowledge,
} from "../../platform/server-functions/planning";
import { plainErrorFor, plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { PlanningKnowledgeOutlineSnapshot, PlanningKnowledgePage } from "../board/contracts";
import { scopedSignal } from "../local-draft";
import type {
  KnowledgeGeneration,
  KnowledgeSearchResult,
  OpenRepositoryDocument,
  RepositoryDocument,
} from "./contracts";
import type { KnowledgeDraft } from "./draft";

const sig = (signal?: AbortSignal) => (signal ? { signal } : {});

export function createKnowledgeState(options: {
  userId: Accessor<string>;
  projectID: Accessor<string | undefined>;
  canDevelop(): boolean;
  tabs(): WorkspaceTab[];
  openTab(tab: WorkspaceTab, publish?: boolean): void;
  mutate(operation: () => Promise<unknown>): Promise<unknown>;
  onError(message: string): void;
}) {
  const drafts = new Map<string, KnowledgeDraft>();
  const tabOpen = () => options.tabs().some((tab) => tab.view === "knowledge");
  const accessScope = createMemo(() => `${options.projectID() ?? ""}:${options.canDevelop()}`);

  const [explicitPageID, setExplicitPageID] = createSignal<string>();
  const [docsRequested, setDocsRequested] = scopedSignal(accessScope, () => false);
  const [document, setDocument] = scopedSignal<OpenRepositoryDocument | undefined>(
    accessScope,
    () => undefined,
  );
  const [results, setResults] = scopedSignal<KnowledgeSearchResult[]>(accessScope, () => []);
  const [query, setQuery] = createSignal("");

  const outlineProjectId = () => (tabOpen() ? options.projectID() : undefined);
  const outlineQuery = createAsyncRead<PlanningKnowledgeOutlineSnapshot, string>({
    scope: outlineProjectId,
    readSource: (id) => ({ projectId: id, scope: "knowledge", resourceId: id }),
    fetch: (id, signal) => getPlanningKnowledgeOutline({ ...sig(signal), data: id }),
    preloadKey: (id) => queryKeys.planningOutline(options.userId(), id),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const projectedOutline = createKeyedListProjection(() => outlineQuery.data()?.pages ?? []);
  const pages = {
    ...toPlanningResult(
      outlineQuery,
      () => outlineProjectId() !== undefined,
      (s) => s.pages,
    ),
    data: () => (outlineQuery.data() !== undefined ? projectedOutline : undefined),
  };

  const selectedPageID = createMemo(() => {
    if (document()) return undefined;
    if (explicitPageID()) return explicitPageID();
    const list = pages.data() ?? [];
    return (list.find((p) => !p.parentId) ?? list[0])?.id;
  });

  const pageScope = () => {
    const [projectId, pageId] = [options.projectID(), selectedPageID()];
    return projectId && pageId && tabOpen() ? { projectId, pageId } : undefined;
  };
  const pageQuery = createAsyncRead<
    PlanningKnowledgePage | null,
    { projectId: string; pageId: string }
  >({
    scope: pageScope,
    readSource: (t) => ({ projectId: t.projectId, scope: "knowledge", resourceId: t.projectId }),
    fetch: (t, signal) =>
      getPlanningKnowledgePage({ ...sig(signal), data: { projectId: t.projectId, id: t.pageId } }),
    preloadKey: (t) => queryKeys.planningPage(options.userId(), t.projectId, t.pageId),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const page = toPlanningResult(
    pageQuery,
    () => pageScope() !== undefined,
    (d) => d ?? undefined,
  );

  const generationQuery = createAsyncRead<KnowledgeGeneration | undefined, string>({
    scope: outlineProjectId,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: "" }),
    fetch: async (projectId, signal) =>
      (await getKnowledgeGeneration({ ...sig(signal), data: projectId })) ?? undefined,
    fallbackError: "Wiki status could not be loaded.",
  });

  const documentsQuery = createAsyncRead<RepositoryDocument[], string>({
    scope: () => (options.canDevelop() && docsRequested() ? options.projectID() : undefined),
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: "" }),
    fetch: async (projectId, signal) =>
      (await getRepositoryDocuments({ ...sig(signal), data: projectId })).documents,
    fallbackError: "Repository documents could not be loaded.",
  });

  let docAbort: AbortController | undefined;
  let searchAbort: AbortController | undefined;
  onCleanup(() => {
    docAbort?.abort();
    searchAbort?.abort();
  });

  async function refresh(signal?: AbortSignal) {
    const projectId = options.projectID();
    if (!projectId) return;
    const value = await getKnowledgeGeneration({ ...sig(signal), data: projectId });
    if (options.projectID() !== projectId) return;
    generationQuery.mutate(value ?? undefined);
    if (docsRequested()) await documentsQuery.reload();
  }

  return {
    drafts,
    outlineQuery,
    pageQuery,
    pages,
    page,
    loading: () => pages.loading() || Boolean(selectedPageID() && page.loading()),
    selectedPageID,
    documents: () => documentsQuery.data() ?? [],
    document,
    generation: generationQuery.data,
    results,
    query,
    refresh,
    async loadDocuments() {
      if (!options.projectID() || !options.canDevelop()) return;
      if (!docsRequested()) {
        setDocsRequested(true);
        return;
      }
      await documentsQuery.reload();
    },
    async open(publish = true) {
      const projectId = options.projectID();
      if (!projectId) return;
      searchAbort?.abort();
      setQuery("");
      setResults([]);
      options.openTab({ id: `knowledge:${projectId}`, view: "knowledge", label: "Wiki" }, publish);
      try {
        await refresh();
      } catch (cause) {
        if (options.projectID() === projectId)
          options.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "Wiki status could not be loaded.",
          );
      }
    },
    select(pageID: string | undefined) {
      docAbort?.abort();
      setExplicitPageID(pageID);
      setDocument(undefined);
    },
    reset() {
      docAbort?.abort();
      searchAbort?.abort();
      setDocsRequested(false);
      setExplicitPageID(undefined);
      setDocument(undefined);
      generationQuery.mutate(undefined);
      setResults([]);
      setQuery("");
    },
    async generate() {
      const projectId = options.projectID();
      if (!projectId) return;
      const value = await generateKnowledge({ data: projectId });
      if (options.projectID() === projectId) generationQuery.mutate(value ?? undefined);
    },
    save: (pageId: string, expectedVersion: number, title: string, body: string) =>
      saveKnowledgePage({ data: { id: pageId, input: { expectedVersion, title, body } } }),
    async archive() {
      const current = page.data();
      if (!current) return false;
      let archived = false;
      await options.mutate(async () => {
        await archiveKnowledgePage({ data: { id: current.id, input: current.version } });
        archived = true;
        if (explicitPageID() === current.id) setExplicitPageID(undefined);
      });
      return archived;
    },
    async openDocument(path: string) {
      docAbort?.abort();
      const projectId = options.projectID();
      if (!projectId || !options.canDevelop()) return false;
      const ctrl = new AbortController();
      docAbort = ctrl;
      try {
        const value = await getRepositoryDocument({
          signal: ctrl.signal,
          data: { id: projectId, input: path },
        });
        if (ctrl.signal.aborted || options.projectID() !== projectId || !options.canDevelop())
          return false;
        setDocument(value);
        setExplicitPageID(undefined);
        return true;
      } catch (cause) {
        if (!ctrl.signal.aborted && options.projectID() === projectId)
          options.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "The repository document could not load.",
          );
        return false;
      }
    },
    async search(text: string): Promise<"found" | "failed" | "superseded"> {
      searchAbort?.abort();
      const projectId = options.projectID();
      setQuery(text);
      if (!projectId || !text.trim()) {
        setResults([]);
        return "found";
      }
      const ctrl = new AbortController();
      searchAbort = ctrl;
      try {
        const body = await searchKnowledge({
          signal: ctrl.signal,
          data: { id: projectId, input: text.trim() },
        });
        if (ctrl.signal.aborted || options.projectID() !== projectId) return "superseded";
        setResults(body.results);
        return "found";
      } catch {
        return ctrl.signal.aborted || options.projectID() !== projectId ? "superseded" : "failed";
      }
    },
  };
}
