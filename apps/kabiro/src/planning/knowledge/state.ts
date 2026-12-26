import { type Accessor, createMemo, createSignal, onCleanup } from "solid-js";
import { createAsyncRead, createKeyedListProjection } from "../../app/realtime/reads";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorFor, plainErrorMessage } from "../../shared/command-error";
import type { PlanningKnowledgeOutlineSnapshot, PlanningKnowledgePage } from "../board/contracts";
import { scopedSignal } from "../local-draft";
import type {
  KnowledgeGeneration,
  KnowledgeSearchResult,
  OpenRepositoryDocument,
  RepositoryDocument,
} from "./contracts";
import type { KnowledgeDraft } from "./draft";

export function createKnowledgeState(options: {
  projectID: Accessor<string | undefined>;
  pageID: Accessor<string | undefined>;
  canDevelop(): boolean;
  mutate(operation: () => Promise<unknown>): Promise<unknown>;
  onError(message: string): void;
}) {
  const drafts = new Map<string, KnowledgeDraft>();
  const accessScope = createMemo(() => `${options.projectID() ?? ""}:${options.canDevelop()}`);

  const [docsRequested, setDocsRequested] = scopedSignal(accessScope, () => false);
  const [document, setDocument] = scopedSignal<OpenRepositoryDocument | undefined>(
    accessScope,
    () => undefined,
  );
  const [results, setResults] = scopedSignal<KnowledgeSearchResult[]>(accessScope, () => []);
  const [query, setQuery] = createSignal("");

  const outlineQuery = createAsyncRead<PlanningKnowledgeOutlineSnapshot, string>({
    scope: options.projectID,
    readSource: (id) => ({ projectId: id, scope: "knowledge", resourceId: id }),
    fetch: (id, signal) => rpc.getPlanningKnowledgeOutline(id, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const projectedOutline = createKeyedListProjection(() => outlineQuery.data()?.pages ?? []);
  const pages = () => (outlineQuery.data() !== undefined ? projectedOutline : undefined);

  createChangeEffect(options.pageID, (id) => {
    if (id) setDocument(undefined);
  });

  const selectedPageID = createMemo(() => {
    if (document()) return undefined;
    const routed = options.pageID();
    if (routed) return routed;
    const list = pages() ?? [];
    return (list.find((p) => !p.parentId) ?? list[0])?.id;
  });

  const pageQuery = createAsyncRead<
    PlanningKnowledgePage | null,
    { projectId: string; pageId: string }
  >({
    scope: () => {
      const [projectId, pageId] = [options.projectID(), selectedPageID()];
      return projectId && pageId ? { projectId, pageId } : undefined;
    },
    readSource: (t) => ({ projectId: t.projectId, scope: "knowledge", resourceId: t.pageId }),
    fetch: (t, signal) =>
      rpc.getPlanningKnowledgePage({ projectId: t.projectId, id: t.pageId }, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const page = () => pageQuery.data() ?? undefined;

  const generationQuery = createAsyncRead<KnowledgeGeneration | undefined, string>({
    scope: options.projectID,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: async (projectId, signal) =>
      (await rpc.getKnowledgeGeneration(projectId, signal)) ?? undefined,
    fallbackError: "Wiki status could not be loaded.",
  });

  const documentsQuery = createAsyncRead<RepositoryDocument[], string>({
    scope: () => (options.canDevelop() && docsRequested() ? options.projectID() : undefined),
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: async (projectId, signal) =>
      (await rpc.getRepositoryDocuments(projectId, signal)).documents,
    fallbackError: "Repository documents could not be loaded.",
  });

  let docAbort: AbortController | undefined;
  let searchAbort: AbortController | undefined;
  onCleanup(() => {
    docAbort?.abort();
    searchAbort?.abort();
  });

  return {
    drafts,
    outlineQuery,
    pageQuery,
    pages,
    page,
    loading: () => outlineQuery.loading() || Boolean(selectedPageID() && pageQuery.loading()),
    selectedPageID,
    documents: () => documentsQuery.data() ?? [],
    document,
    generation: generationQuery.data,
    results,
    query,
    clearDocument() {
      docAbort?.abort();
      setDocument(undefined);
    },
    async loadDocuments() {
      if (!options.projectID() || !options.canDevelop()) return;
      if (!docsRequested()) setDocsRequested(true);
      else await documentsQuery.reload();
    },
    async generate() {
      const projectId = options.projectID();
      if (!projectId) return;
      const value = await rpc.generateKnowledge(projectId);
      if (options.projectID() === projectId) generationQuery.mutate(value ?? undefined);
    },
    save: (pageId: string, expectedVersion: number, title: string, body: string) =>
      rpc.saveKnowledgePage({ id: pageId, input: { expectedVersion, title, body } }),
    async archive() {
      const current = page();
      if (!current) return false;
      let archived = false;
      await options.mutate(async () => {
        await rpc.archiveKnowledgePage({ id: current.id, input: current.version });
        archived = true;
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
        const value = await rpc.getRepositoryDocument({ id: projectId, input: path }, ctrl.signal);
        if (ctrl.signal.aborted || options.projectID() !== projectId || !options.canDevelop())
          return false;
        setDocument(value);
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
        const body = await rpc.searchKnowledge({ id: projectId, input: text.trim() }, ctrl.signal);
        if (ctrl.signal.aborted || options.projectID() !== projectId) return "superseded";
        setResults(body.results);
        return "found";
      } catch {
        return ctrl.signal.aborted || options.projectID() !== projectId ? "superseded" : "failed";
      }
    },
  };
}
