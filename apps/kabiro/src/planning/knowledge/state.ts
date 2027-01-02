import { type Accessor, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import {
  createAsyncRead,
  createKeyedListProjection,
  useKabiroReadStatus,
} from "../../app/realtime/reads";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorFor, plainErrorMessage } from "../../shared/command-error";
import type { PlanningKnowledgeOutlineSnapshot, PlanningKnowledgePage } from "../board/contracts";
import { scopedSignal } from "../local-draft";
import type {
  KnowledgeSearchResult,
  OpenRepositoryDocument,
  RepositoryDocument,
} from "./contracts";
import type { WikiDocSnapshot } from "./draft";

const visitedPages = new WeakMap<object, Map<string, { epoch: number; pageID: string }>>();

export function createKnowledgeState(options: {
  projectID: Accessor<string | undefined>;
  pageID: Accessor<string | undefined>;
  canDevelop(): boolean;
  mutate(operation: () => Promise<unknown>): Promise<unknown>;
  onError(message: string): void;
}) {
  const reads = useKabiroReadStatus();
  const remembered = reads
    ? (visitedPages.get(reads) ?? new Map<string, { epoch: number; pageID: string }>())
    : new Map<string, { epoch: number; pageID: string }>();
  if (reads) visitedPages.set(reads, remembered);
  const drafts = new Map<string, WikiDocSnapshot>();
  const accessScope = createMemo(() => `${options.projectID() ?? ""}:${options.canDevelop()}`);

  const [docsRequested, setDocsRequested] = scopedSignal(accessScope, () => false);
  const [documentTarget, setDocumentTarget] = scopedSignal<
    | {
        kind: "loading" | "document";
        requestID: string;
        path: string;
        routeID: string | undefined;
        finish: (opened: boolean) => void;
      }
    | undefined
  >(accessScope, () => undefined);
  const [results, setResults] = scopedSignal<KnowledgeSearchResult[]>(accessScope, () => []);
  const [query, setQuery] = createSignal("");

  const outlineQuery = createAsyncRead<PlanningKnowledgeOutlineSnapshot, string>({
    scope: options.projectID,
    dedupeKey: (id) => `wiki:outline:${id}`,
    readSource: (id) => ({ projectId: id, scope: "knowledge", resourceId: id }),
    fetch: (id, signal) => rpc.getPlanningKnowledgeOutline(id, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const projectedOutline = createKeyedListProjection(() => outlineQuery.data()?.pages ?? []);
  const pages = () => (outlineQuery.data() !== undefined ? projectedOutline : undefined);

  createChangeEffect(
    options.pageID,
    (id) => {
      if (id || untrack(documentTarget)?.kind !== "document") setDocumentTarget(undefined);
    },
    { defer: true },
  );

  createChangeEffect(
    () => [documentTarget(), options.pageID()] as const,
    ([target, routeID]) => {
      if (target && routeID !== target.routeID && (routeID || target.kind !== "document"))
        target.finish(false);
      return () => target?.finish(false);
    },
  );

  const documentQuery = createAsyncRead<
    OpenRepositoryDocument,
    { projectId: string; path: string; routeID: string | undefined; requestID: string }
  >({
    scope: () => {
      const projectId = options.projectID();
      const target = documentTarget();
      const routeID = options.pageID();
      return projectId &&
        options.canDevelop() &&
        target &&
        (routeID === target.routeID || (!routeID && target.kind === "document"))
        ? { projectId, path: target.path, routeID: target.routeID, requestID: target.requestID }
        : undefined;
    },
    fetch: ({ projectId, path }, signal) =>
      rpc.getRepositoryDocument({ id: projectId, input: path }, signal),
    fallbackError: "The repository document could not load.",
    formatError: plainErrorFor,
    onSuccess: (_value, scope) => {
      const target = documentTarget();
      if (target?.requestID === scope.requestID) {
        target.finish(true);
        setDocumentTarget({ ...target, kind: "document" });
      }
    },
    onError: (cause) => {
      documentTarget()?.finish(false);
      options.onError(
        plainErrorMessage(
          cause instanceof Error ? cause.message : "The repository document could not load.",
        ),
      );
    },
  });
  const document = documentQuery.data;

  const selectedPageID = createMemo(() => {
    if (document()) return undefined;
    const routed = options.pageID();
    if (routed) return routed;
    const projectID = options.projectID();
    const previous = projectID ? remembered.get(projectID) : undefined;
    const list = pages();
    if (
      previous?.epoch === (reads?.sessionEpoch() ?? 0) &&
      (list === undefined || list.some((page) => page.id === previous.pageID))
    )
      return previous.pageID;
    if (!list) return undefined;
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
    dedupeKey: (t) => `wiki:page:${t.projectId}:${t.pageId}`,
    fetch: (t, signal) =>
      rpc.getPlanningKnowledgePage({ projectId: t.projectId, id: t.pageId }, signal),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
    onSuccess: (page, scope) => {
      if (!page) {
        if (remembered.get(scope.projectId)?.pageID === scope.pageId)
          remembered.delete(scope.projectId);
        return;
      }
      remembered.delete(scope.projectId);
      remembered.set(scope.projectId, { epoch: reads?.sessionEpoch() ?? 0, pageID: page.id });
      const oldest = remembered.keys().next().value;
      if (remembered.size > 64 && oldest !== undefined) remembered.delete(oldest);
    },
  });
  const page = () => pageQuery.data() ?? undefined;

  const documentsQuery = createAsyncRead<RepositoryDocument[], string>({
    scope: () => (options.canDevelop() && docsRequested() ? options.projectID() : undefined),
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: async (projectId, signal) =>
      (await rpc.getRepositoryDocuments(projectId, signal)).documents,
    fallbackError: "Repository documents could not be loaded.",
  });

  let searchAbort: AbortController | undefined;
  onCleanup(() => {
    searchAbort?.abort();
  });

  return {
    drafts,
    outlineQuery,
    pageQuery,
    pages,
    page,
    loading: () => (selectedPageID() ? pageQuery.loading() : outlineQuery.loading()),
    documents: () => documentsQuery.data() ?? [],
    document,
    results,
    query,
    clearDocument() {
      setDocumentTarget(undefined);
    },
    async loadDocuments() {
      if (!options.projectID() || !options.canDevelop()) return;
      if (!docsRequested()) setDocsRequested(true);
      else await documentsQuery.reload();
    },
    async createPage(title: string, body: string, parentId?: string | null) {
      const projectId = options.projectID();
      if (!projectId) return undefined;
      const created = await rpc.createKnowledgePage({
        projectId,
        title,
        body,
        ...(parentId ? { parentId } : {}),
      });
      return created;
    },
    save: (pageId: string, expectedVersion: number, title: string, body: string) =>
      rpc.saveKnowledgePage({ id: pageId, input: { expectedVersion, title, body } }),
    async archive() {
      const current = page();
      if (!current) return false;
      let archived = false;
      await options.mutate(async () => {
        await rpc.archiveKnowledgePage(current.id);
        archived = true;
      });
      return archived;
    },
    async openDocument(path: string) {
      const projectId = options.projectID();
      if (!projectId || !options.canDevelop()) return false;
      const opened = Promise.withResolvers<boolean>();
      const target = {
        kind: "loading" as const,
        requestID: crypto.randomUUID(),
        path,
        routeID: options.pageID(),
        finish: opened.resolve,
      };
      setDocumentTarget(target);
      return opened.promise;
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
