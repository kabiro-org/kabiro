import { type Accessor, createMemo, createSignal } from "solid-js";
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
import type {
  KnowledgeGeneration,
  KnowledgeSearchResult,
  OpenRepositoryDocument,
  RepositoryDocument,
} from "./contracts";
import type { KnowledgeDraft } from "./draft";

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

  const scopedSignal = <T>(initial: () => T) =>
    createSignal<T>(() => {
      accessScope();
      return initial();
    });
  const [explicitPageID, setExplicitPageID] = createSignal<string>();
  const [documents, setDocuments] = scopedSignal<RepositoryDocument[]>(() => []);
  const [document, setDocument] = scopedSignal<OpenRepositoryDocument | undefined>(() => undefined);
  const [results, setResults] = scopedSignal<KnowledgeSearchResult[]>(() => []);
  const [query, setQuery] = createSignal("");

  const outlineProjectId = () => {
    const projectId = options.projectID();
    return projectId && knowledgeTabOpen() ? projectId : undefined;
  };
  const outlineQuery = createLiveQuery<PlanningKnowledgeOutlineSnapshot, string>({
    scope: outlineProjectId,
    readSource: (id) => ({ projectId: id, scope: "knowledge", resourceId: id }),
    fetch: (id, signal) => getPlanningKnowledgeOutline({ ...(signal ? { signal } : {}), data: id }),
    staleCacheKey: (id) => `planning:outline:${options.userId()}:${id}`,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const projectedOutlinePages = createKeyedListProjection(() => outlineQuery.data()?.pages ?? []);
  const rawPages = toPlanningResult(
    outlineQuery,
    () => outlineProjectId() !== undefined,
    (s) => s.pages,
  );
  const pages = {
    ...rawPages,
    data: () => (outlineQuery.data() !== undefined ? projectedOutlinePages : undefined),
  };

  // Solid 2.0 derived selection: auto-pick root page when no explicit page or Git doc is open.
  const selectedPageID = createMemo(() => {
    if (document()) return undefined;
    const explicit = explicitPageID();
    if (explicit) return explicit;
    const list = pages.data() ?? [];
    return (list.find((p) => !p.parentId) ?? list[0])?.id;
  });

  const pageScope = () => {
    const projectId = options.projectID();
    const pageId = selectedPageID();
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
        ...(signal ? { signal } : {}),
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
    scope: () => {
      const projectId = options.projectID();
      return projectId && knowledgeTabOpen() ? projectId : undefined;
    },
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: "" }),
    fetch: async (projectId, signal) =>
      (await getKnowledgeGeneration({ ...(signal ? { signal } : {}), data: projectId })) ??
      undefined,
    fallbackError: "Wiki status could not be loaded.",
    staleCacheKey: (projectId) => `knowledge:generation:${projectId}`,
  });

  let searchRequest = 0;
  let documentRequest = 0;
  let documentsLoaded = "";
  let documentsRead: Promise<void> | undefined;

  const inventoryKey = () => {
    const g = generationQuery.data();
    return `${accessScope()}:${g?.id ?? ""}:${g?.state ?? ""}`;
  };

  async function loadDocuments(signal?: AbortSignal): Promise<void> {
    const projectId = options.projectID();
    if (!projectId || !options.canDevelop()) return;
    const key = inventoryKey();
    if (documentsLoaded === key && documentsLoaded) return;
    if (documentsRead) {
      await documentsRead;
      if (documentsLoaded && documentsLoaded === inventoryKey()) return;
    }
    const scope = accessScope();
    const read = (async () => {
      const source = await getRepositoryDocuments({
        ...(signal ? { signal } : {}),
        data: projectId,
      });
      if (accessScope() !== scope || !options.canDevelop()) return;
      setDocuments(source.documents);
      documentsLoaded = key;
    })();
    documentsRead = read;
    try {
      await read;
    } finally {
      if (documentsRead === read) documentsRead = undefined;
    }
  }

  async function refresh(signal?: AbortSignal) {
    const projectId = options.projectID();
    if (!projectId) return;
    const value = await getKnowledgeGeneration({
      ...(signal ? { signal } : {}),
      data: projectId,
    });
    if (options.projectID() !== projectId) return;
    generationQuery.mutate(value ?? undefined);
    if (documentsLoaded && documentsLoaded !== inventoryKey()) await loadDocuments(signal);
  }

  async function open(publish = true) {
    const projectId = options.projectID();
    if (!projectId) return;
    searchRequest++;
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
  }

  return {
    drafts,
    outlineQuery,
    pageQuery,
    pages,
    page,
    loading: () => pages.loading() || Boolean(selectedPageID() && page.loading()),
    selectedPageID,
    documents,
    document,
    generation: generationQuery.data,
    results,
    query,
    refresh,
    loadDocuments,
    open,
    select(pageID: string | undefined) {
      documentRequest++;
      setExplicitPageID(pageID);
      setDocument(undefined);
    },
    reset() {
      documentsLoaded = "";
      searchRequest++;
      documentRequest++;
      setExplicitPageID(undefined);
      setDocument(undefined);
      setDocuments([]);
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
      const request = ++documentRequest;
      const projectId = options.projectID();
      if (!projectId || !options.canDevelop()) return false;
      try {
        const value = await getRepositoryDocument({ data: { id: projectId, input: path } });
        if (
          options.projectID() !== projectId ||
          request !== documentRequest ||
          !options.canDevelop()
        )
          return false;
        setDocument(value);
        setExplicitPageID(undefined);
        return true;
      } catch (cause) {
        if (options.projectID() === projectId && request === documentRequest)
          options.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "The repository document could not load.",
          );
        return false;
      }
    },
    async search(text: string): Promise<"found" | "failed" | "superseded"> {
      const projectId = options.projectID();
      const request = ++searchRequest;
      setQuery(text);
      if (!projectId || !text.trim()) {
        setResults([]);
        return "found";
      }
      try {
        const body = await searchKnowledge({ data: { id: projectId, input: text.trim() } });
        if (request !== searchRequest || options.projectID() !== projectId) return "superseded";
        setResults(body.results);
        return "found";
      } catch {
        if (request !== searchRequest || options.projectID() !== projectId) return "superseded";
        return "failed";
      }
    },
  };
}
