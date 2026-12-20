import { type Accessor, createMemo, createSignal, onCleanup } from "solid-js";
import {
  createKeyedListProjection,
  createLiveQuery,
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

const optSignal = (signal?: AbortSignal) => (signal ? { signal } : {});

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
  const knowledgeTabOpen = () => options.tabs().some((tab) => tab.view === "knowledge");
  const accessScope = createMemo(() => `${options.projectID() ?? ""}:${options.canDevelop()}`);

  const [explicitPageID, setExplicitPageID] = createSignal<string>();
  const [documentsRequested, setDocumentsRequested] = scopedSignal(accessScope, () => false);
  const [document, setDocument] = scopedSignal<OpenRepositoryDocument | undefined>(
    accessScope,
    () => undefined,
  );
  const [results, setResults] = scopedSignal<KnowledgeSearchResult[]>(accessScope, () => []);
  const [query, setQuery] = createSignal("");

  const outlineProjectId = () => (knowledgeTabOpen() ? options.projectID() : undefined);
  const outlineQuery = createLiveQuery<PlanningKnowledgeOutlineSnapshot, string>({
    scope: outlineProjectId,
    readSource: (id) => ({ projectId: id, scope: "knowledge", resourceId: id }),
    fetch: (id, signal) => getPlanningKnowledgeOutline({ ...optSignal(signal), data: id }),
    staleCacheKey: (id) => `planning:outline:${options.userId()}:${id}`,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const projectedOutlinePages = createKeyedListProjection(() => outlineQuery.data()?.pages ?? []);
  const pages = {
    ...toPlanningResult(
      outlineQuery,
      () => outlineProjectId() !== undefined,
      (s) => s.pages,
    ),
    data: () => (outlineQuery.data() !== undefined ? projectedOutlinePages : undefined),
  };

  const selectedPageID = createMemo(() => {
    if (document()) return undefined;
    if (explicitPageID()) return explicitPageID();
    const list = pages.data() ?? [];
    return (list.find((p) => !p.parentId) ?? list[0])?.id;
  });

  const pageScope = () => {
    const [projectId, pageId] = [options.projectID(), selectedPageID()];
    return projectId && pageId && knowledgeTabOpen() ? { projectId, pageId } : undefined;
  };
  const pageQuery = createLiveQuery<
    PlanningKnowledgePage | null,
    { projectId: string; pageId: string }
  >({
    scope: pageScope,
    readSource: (t) => ({ projectId: t.projectId, scope: "knowledge", resourceId: t.projectId }),
    fetch: (t, signal) =>
      getPlanningKnowledgePage({
        ...optSignal(signal),
        data: { projectId: t.projectId, id: t.pageId },
      }),
    staleCacheKey: (t) => `planning:page:${options.userId()}:${t.projectId}:${t.pageId}`,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const page = toPlanningResult(
    pageQuery,
    () => pageScope() !== undefined,
    (data) => data ?? undefined,
  );

  const generationQuery = createLiveQuery<KnowledgeGeneration | undefined, string>({
    scope: outlineProjectId,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: "" }),
    fetch: async (projectId, signal) =>
      (await getKnowledgeGeneration({ ...optSignal(signal), data: projectId })) ?? undefined,
    fallbackError: "Wiki status could not be loaded.",
    staleCacheKey: (projectId) => `knowledge:generation:${projectId}`,
  });

  const documentsQuery = createLiveQuery<RepositoryDocument[], string>({
    scope: () => (options.canDevelop() && documentsRequested() ? options.projectID() : undefined),
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: "" }),
    fetch: async (projectId, signal) =>
      (await getRepositoryDocuments({ ...optSignal(signal), data: projectId })).documents,
    fallbackError: "Repository documents could not be loaded.",
  });

  let documentAbort: AbortController | undefined;
  let searchAbort: AbortController | undefined;
  onCleanup(() => {
    documentAbort?.abort();
    searchAbort?.abort();
  });

  async function refresh(signal?: AbortSignal) {
    const projectId = options.projectID();
    if (!projectId) return;
    const value = await getKnowledgeGeneration({ ...optSignal(signal), data: projectId });
    if (options.projectID() !== projectId) return;
    generationQuery.mutate(value ?? undefined);
    if (documentsRequested()) await documentsQuery.reload();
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
      if (!documentsRequested()) {
        setDocumentsRequested(true);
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
      documentAbort?.abort();
      setExplicitPageID(pageID);
      setDocument(undefined);
    },
    reset() {
      documentAbort?.abort();
      searchAbort?.abort();
      setDocumentsRequested(false);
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
      documentAbort?.abort();
      const projectId = options.projectID();
      if (!projectId || !options.canDevelop()) return false;
      const controller = new AbortController();
      documentAbort = controller;
      try {
        const value = await getRepositoryDocument({
          signal: controller.signal,
          data: { id: projectId, input: path },
        });
        if (controller.signal.aborted || options.projectID() !== projectId || !options.canDevelop())
          return false;
        setDocument(value);
        setExplicitPageID(undefined);
        return true;
      } catch (cause) {
        if (!controller.signal.aborted && options.projectID() === projectId)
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
      const controller = new AbortController();
      searchAbort = controller;
      try {
        const body = await searchKnowledge({
          signal: controller.signal,
          data: { id: projectId, input: text.trim() },
        });
        if (controller.signal.aborted || options.projectID() !== projectId) return "superseded";
        setResults(body.results);
        return "found";
      } catch {
        return controller.signal.aborted || options.projectID() !== projectId
          ? "superseded"
          : "failed";
      }
    },
  };
}
