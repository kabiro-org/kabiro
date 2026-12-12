import { createEffect, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { type knowledgeIcons, withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import {
  createWorkspaceNavigation,
  WorkspaceNavigationToggle,
} from "../../app/ui/workspace-navigation";
import { plainErrorMessage } from "../../shared/command-error";
import type {
  KnowledgeGeneration,
  KnowledgePage,
  KnowledgePageOutline,
  KnowledgeRevision,
  KnowledgeSave,
  KnowledgeSearchResult,
  OpenRepositoryDocument,
  RepositoryDocument,
} from "./contracts";
import {
  acknowledgeDraft,
  draftDirty,
  draftFrom,
  type KnowledgeDraft,
  type KnowledgeSubmission,
  pageSnapshot,
  readDraft,
  reconcileDraft,
} from "./draft";
import { WikiNavigationResize } from "./navigation-resize";
import { KnowledgeTree, type PageMove } from "./page-tree";
import { WikiSearch } from "./wiki-search";
import { WorkspaceDocument } from "./workspace-document";
import { WorkspaceEmptyState, WorkspaceGenerationBanner } from "./workspace-generation";
import { WorkspaceHistoricalRevision, WorkspaceVersionHistoryPanel } from "./workspace-history";

type HistoryDrawerState =
  | { readonly kind: "closed" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly revisionID: string | undefined;
      readonly restoring: boolean;
      readonly restoreError: string;
    };

export function KnowledgeWorkspace(props: {
  pages: KnowledgePageOutline[];
  selectedPage?: KnowledgePage | undefined;
  loading: boolean;
  documents: RepositoryDocument[];
  openDocument?: OpenRepositoryDocument | undefined;
  generation?: KnowledgeGeneration | undefined;
  revisions: KnowledgeRevision[];
  searchResults: KnowledgeSearchResult[];
  searchQuery: string;
  pending: boolean;
  projectID: string;
  userID: string;
  repositoryURL: string;
  canDevelop: boolean;
  drafts: Map<string, KnowledgeDraft>;
  onSelectPage(pageID: string): void;
  onOpenDocument(path: string): void;
  onLoadDocuments?: (() => Promise<void>) | undefined;
  onGenerate(): void;
  onSearch(query: string): Promise<"found" | "failed" | "superseded">;
  onSavePage(
    pageId: string,
    expectedVersion: number,
    title: string,
    body: string,
  ): Promise<KnowledgeSave>;
  onHistory(pageID: string): Promise<void>;
  onSources(pageID: string): Promise<Array<{ path: string; commitSha: string }>>;
  onArchive(): void;
  onMove(move: PageMove): Promise<void>;
  onIcon(icon: (typeof knowledgeIcons)[number]): Promise<void>;
  onOpenIDE(): void;
  onCreateTicketFromSelection?: ((selectedText: string, pageTitle?: string) => void) | undefined;
  onRestore(pageID: string, revisionID: string, expectedVersion: number): Promise<KnowledgeSave>;
}) {
  const draftStore = untrack(() => props.drafts);
  const hasPublishedPages = () => props.pages.some((page) => page.state === "active");
  const documentKey = () =>
    `${props.userID}:${props.projectID}:${props.openDocument ? `document:${props.openDocument.path}` : `page:${props.selectedPage?.id ?? "none"}`}`;
  const [searchOpen, setSearchOpen] = createSignal(false);
  let workspace: HTMLDivElement | undefined;
  let navigationRoot: HTMLDivElement | undefined;
  let sidebar: HTMLElement | undefined;
  const navigation = createWorkspaceNavigation({
    root: () => navigationRoot,
    panel: () => sidebar,
    breakpoint: 760,
  });
  const navigationTitle = () => (
    <WorkspaceNavigationToggle
      navigation={navigation}
      label={t("knowledge.wikiBrowsePages")}
      title={t("knowledge.wikiPages")}
    />
  );
  const [draft, setDraft] = createSignal<KnowledgeDraft>();
  const dirty = () => {
    const current = draft();
    return current ? draftDirty(current) : false;
  };
  const validationHint = () => {
    const current = draft();
    if (!current || props.openDocument) return "";
    const missingTitle = !current.title.trim();
    const missingBody = !current.body.trim();
    if (missingTitle && missingBody) return t("knowledge.wikiValidationTitleAndBodyRequired");
    if (missingTitle) return t("knowledge.wikiValidationTitleRequired");
    if (missingBody) return t("knowledge.wikiValidationBodyRequired");
    return "";
  };
  const [saveState, setSaveState] = createSignal<"idle" | "saving" | "saved" | "failed">("idle");
  const [saveError, setSaveError] = createSignal("");
  const [linkNotice, setLinkNotice] = createSignal("");
  let pageMenu: HTMLDivElement | undefined;
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  const submissions = new Map<string, KnowledgeSubmission>();
  const [historyState, setHistoryState] = createSignal<HistoryDrawerState>({ kind: "closed" });
  const historyOpen = () => historyState().kind !== "closed";
  const historyRevisionID = () => {
    const state = historyState();
    return state.kind === "ready" ? state.revisionID : undefined;
  };
  const historyLoading = () => historyState().kind === "loading";
  const historyError = () => {
    const state = historyState();
    return state.kind === "error" ? state.message : "";
  };
  const restoring = () => {
    const state = historyState();
    return state.kind === "ready" && state.restoring;
  };
  const restoreError = () => {
    const state = historyState();
    return state.kind === "ready" ? state.restoreError : "";
  };
  const historicalRevision = () => {
    const id = historyRevisionID();
    return id ? props.revisions.find((revision) => revision.id === id) : undefined;
  };

  async function restoreRevision(revision: KnowledgeRevision) {
    const page = props.selectedPage;
    const key = draftKey;
    const current = draft();
    if (!page || !key || !current || draftDirty(current) || submissions.has(key)) return;
    const submission: KnowledgeSubmission = {
      kind: "restore",
      draft: current,
      target: {
        id: page.id,
        version: page.version + 1,
        title: revision.title,
        body: withoutRepeatedTitle(revision.body, revision.title),
      },
    };
    const history = historyRequest;
    submissions.set(key, submission);
    clearTimeout(autosaveTimer);
    setHistoryState((prev) =>
      prev.kind === "ready" ? { ...prev, restoring: true, restoreError: "" } : prev,
    );
    try {
      const saved = await props.onRestore(page.id, revision.id, page.version);
      settleDraft(key, submission, saved);
      if (draftKey === key && historyRequest === history) closeHistory();
    } catch (cause) {
      if (draftKey === key) {
        const message =
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("knowledge.wikiRestoreFailed");
        setHistoryState((prev) =>
          prev.kind === "ready" ? { ...prev, restoring: false, restoreError: message } : prev,
        );
      }
    } finally {
      submissions.delete(key);
      if (draftKey === key) {
        setHistoryState((prev) =>
          prev.kind === "ready" && prev.restoring ? { ...prev, restoring: false } : prev,
        );
        scheduleSave();
      }
    }
  }

  let historyRequest = 0;
  function closeHistory() {
    historyRequest += 1;
    setHistoryState({ kind: "closed" });
  }

  function selectHistoryRevision(revisionID: string | undefined) {
    setHistoryState((prev) =>
      prev.kind === "ready" ? { ...prev, revisionID, restoreError: "" } : prev,
    );
  }

  function navigateWiki(href: string) {
    const slug = /^#wiki\/([a-z0-9-]+)$/.exec(href)?.[1];
    if (!slug) return false;
    const page = props.pages.find((page) => page.slug === slug && page.state === "active");
    if (page) {
      setLinkNotice("");
      closeHistory();
      props.onSelectPage(page.id);
    } else setLinkNotice(t("knowledge.wikiPageUnavailable"));
    return true;
  }

  async function openHistory() {
    if (historyOpen()) {
      closeHistory();
      return;
    }
    const page = props.selectedPage;
    if (!page) return;
    const request = ++historyRequest;
    setHistoryState({ kind: "loading" });
    try {
      await props.onHistory(page.id);
      if (historyRequest === request) {
        onSettled(() => {
          if (historyRequest === request) {
            setHistoryState({
              kind: "ready",
              revisionID: props.revisions[0]?.id,
              restoring: Boolean(draftKey && submissions.get(draftKey)?.kind === "restore"),
              restoreError: "",
            });
          }
        });
      }
    } catch {
      if (historyRequest === request) {
        setHistoryState({ kind: "error", message: t("knowledge.wikiHistoryLoadFailed") });
      }
    }
  }

  let draftKey: string | undefined;
  function retainDraft(current = untrack(draft)) {
    if (!draftKey) return;
    storeDraft(draftKey, current);
  }

  function storeDraft(key: string, current: KnowledgeDraft | undefined) {
    if (current && draftDirty(current)) {
      draftStore.set(key, current);
      try {
        localStorage.setItem(`wiki-draft:${key}`, JSON.stringify(current));
      } catch {
        if (draftKey === key) setSaveError(t("knowledge.wikiStorageUnavailable"));
      }
    } else {
      draftStore.delete(key);
      try {
        localStorage.removeItem(`wiki-draft:${key}`);
      } catch {
        /* Saved content is authoritative. */
      }
    }
  }

  onCleanup(() => {
    clearTimeout(autosaveTimer);
    retainDraft();
  });

  function readyPageSnapshot(page: KnowledgePage | undefined) {
    if (!page || (page.currentRevisionId && !page.currentRevision)) return undefined;
    return pageSnapshot(page);
  }

  createChangeEffect(
    () => ({
      key: documentKey(),
      incoming: !props.openDocument ? readyPageSnapshot(props.selectedPage) : undefined,
    }),
    ({ key, incoming }) => {
      if (key === draftKey) return;
      clearTimeout(autosaveTimer);
      retainDraft();
      closeHistory();
      draftKey = key;
      let retained = draftStore.get(key);
      try {
        retained ??= readDraft(key, localStorage);
      } catch {
        /* In-memory drafts remain available. */
      }
      const next = incoming;
      setDraft(next ? (retained ? reconcileDraft(retained, next) : draftFrom(next)) : retained);
      setSaveState(submissions.get(key)?.kind === "save" ? "saving" : "idle");
      setSaveError("");
      setLinkNotice("");
    },
  );

  createEffect(
    () => (!props.openDocument ? readyPageSnapshot(props.selectedPage) : undefined),
    (incoming) => {
      // Reconcile an observed server revision against one snapshot of local work.
      if (!incoming) return;
      const current = untrack(draft);
      if (!current) {
        let retained = draftKey ? draftStore.get(draftKey) : undefined;
        try {
          retained ??= draftKey ? readDraft(draftKey, localStorage) : undefined;
        } catch {
          /* In-memory drafts remain available. */
        }
        setDraft(retained ? reconcileDraft(retained, incoming) : draftFrom(incoming));
        return;
      }
      if (current.base.id !== incoming.id) return;
      const submitted = draftKey ? submissions.get(draftKey) : undefined;
      const ownWrite =
        submitted &&
        incoming.version === submitted.target.version &&
        incoming.title === submitted.target.title &&
        incoming.body === submitted.target.body;
      const next = ownWrite
        ? acknowledgeDraft(current, submitted, incoming)
        : reconcileDraft(current, incoming);
      if (next !== current) {
        setDraft(next);
      }
    },
  );

  function changeDraft(field: "title" | "body", value: string) {
    if (untrack(saveState) === "failed") {
      setSaveState("idle");
      setSaveError("");
    }
    setDraft((current) => (current ? { ...current, [field]: value } : current));
  }

  createEffect(
    () => draft(),
    (current) => {
      if (!current) return;
      retainDraft(current);
      // A failure requires explicit retry, not another observer-driven save.
      if (untrack(saveState) !== "failed") scheduleSave(current);
    },
  );

  function scheduleSave(current = untrack(draft)) {
    clearTimeout(autosaveTimer);
    if (
      !current ||
      current.conflict ||
      !draftDirty(current) ||
      !current.title.trim() ||
      !current.body.trim()
    )
      return;
    autosaveTimer = setTimeout(() => void save(), 750);
  }

  function keepDraft() {
    const snapshot = readyPageSnapshot(props.selectedPage);
    const current = draft();
    if (!snapshot || !current) return;
    setDraft({ ...current, base: snapshot, conflict: false });
    scheduleSave();
  }

  function useSavedPage() {
    const snapshot = readyPageSnapshot(props.selectedPage);
    if (!snapshot) return;
    setDraft(draftFrom(snapshot));
    retainDraft();
  }

  function settleDraft(key: string, submission: KnowledgeSubmission, saved: KnowledgeSave) {
    const current = draftKey === key ? draft() : draftStore.get(key);
    if (!current) return;
    const acknowledged = acknowledgeDraft(current, submission, {
      id: saved.id,
      version: saved.version,
      title: saved.title,
      body: withoutRepeatedTitle(saved.body, saved.title),
    });
    if (draftKey === key) {
      setDraft(acknowledged);
      setSaveState(current.base.version > saved.version ? "idle" : "saved");
    }
    storeDraft(key, acknowledged);
  }

  async function save() {
    const key = draftKey;
    const submitted = draft();
    if (
      !key ||
      !submitted ||
      props.openDocument ||
      submitted.conflict ||
      !draftDirty(submitted) ||
      !submitted.title.trim() ||
      !submitted.body.trim() ||
      submissions.has(key)
    )
      return;
    const submission: KnowledgeSubmission = {
      kind: "save",
      draft: submitted,
      target: {
        id: submitted.base.id,
        version: submitted.base.version + 1,
        title: submitted.title,
        body: submitted.body,
      },
    };
    submissions.set(key, submission);
    setSaveState("saving");
    setSaveError("");
    let failed = false;
    try {
      const saved = await props.onSavePage(
        submitted.base.id,
        submitted.base.version,
        submitted.title,
        submitted.body,
      );
      settleDraft(key, submission, saved);
    } catch (cause) {
      failed = true;
      if (draftKey === key) {
        setSaveState("failed");
        setSaveError(
          cause instanceof Error ? plainErrorMessage(cause.message) : t("knowledge.wikiSaveFailed"),
        );
        const snapshot = readyPageSnapshot(props.selectedPage);
        const current = draft();
        if (snapshot && current) setDraft(reconcileDraft(current, snapshot));
        retainDraft();
      }
    } finally {
      submissions.delete(key);
      // Solid commits setters after this continuation. Do not inspect the old
      // "saving" snapshot and accidentally retry an unconfirmed write.
      if (draftKey === key && !failed) scheduleSave();
    }
  }

  return (
    <div
      ref={navigationRoot}
      class="wiki-workspace-container workspace-navigation-container col-span-full"
    >
      <div
        ref={workspace}
        class={`knowledge-workspace relative col-span-full grid h-full min-h-0 min-w-0 max-[761px]:[&_.workspace-action-leading]:flex max-[761px]:[&_.workspace-action-status]:order-2 max-[761px]:[&_.workspace-action-status]:basis-full max-[761px]:[&_.workspace-navigation-trigger]:inline-flex ${
          historyOpen()
            ? "has-history grid-cols-[var(--wiki-nav-width,14rem)_var(--space-1)_minmax(0,1fr)_var(--history-panel-width)] max-[761px]:grid-cols-[minmax(0,1fr)] max-[761px]:grid-rows-[minmax(0,1fr)_auto]"
            : "grid-cols-[var(--wiki-nav-width,14rem)_var(--space-1)_minmax(0,1fr)] max-[761px]:grid-cols-[minmax(0,1fr)] max-[761px]:grid-rows-[minmax(0,1fr)]"
        }`}
      >
        <aside
          ref={sidebar}
          id={navigation.id}
          class="knowledge-navigation flex min-h-0 flex-col border-r border-line-subtle bg-transparent max-[761px]:absolute max-[761px]:top-[var(--navigation-menu-top,var(--space-12))] max-[761px]:left-[var(--navigation-menu-left,var(--space-3))] max-[761px]:z-[var(--layer-menu)] max-[761px]:hidden max-[761px]:max-h-[var(--navigation-menu-height,calc(100%-var(--space-12)))] max-[761px]:w-[min(20rem,calc(100%-var(--space-4)))] max-[761px]:overflow-auto max-[761px]:overscroll-contain max-[761px]:rounded-md max-[761px]:glass-document-popover max-[761px]:[scrollbar-color:var(--line-strong)_transparent] max-[761px]:data-[navigation-open=true]:flex"
          aria-label={t("knowledge.wikiNavigation")}
          data-navigation-open={navigation.open() ? "true" : "false"}
        >
          <KnowledgeTree
            projectID={props.projectID}
            pages={props.pages}
            documents={props.canDevelop ? props.documents : []}
            canDevelop={props.canDevelop}
            onSearch={() => {
              navigation.close();
              setSearchOpen(true);
            }}
            selectedPageID={props.selectedPage?.id}
            selectedDocumentPath={props.openDocument?.path}
            search={false}
            snippet={() => undefined}
            onSelectPage={(id) => {
              props.onSelectPage(id);
              navigation.close(true);
            }}
            onOpenDocument={(path) => {
              props.onOpenDocument(path);
              navigation.close(true);
            }}
            onMove={props.onMove}
            onLoadDocuments={props.onLoadDocuments}
          />
        </aside>
        <WikiNavigationResize projectID={props.projectID} workspace={() => workspace} />
        <Show when={searchOpen()}>
          <WikiSearch
            query={props.searchQuery}
            results={props.searchResults}
            canDevelop={props.canDevelop}
            onSearch={props.onSearch}
            onClose={() => {
              setSearchOpen(false);
              navigation.close(true);
            }}
            onSelect={(result) => {
              if (result.kind === "page") props.onSelectPage(result.id);
              else if (props.canDevelop) props.onOpenDocument(result.path);
              setSearchOpen(false);
              navigation.close(true);
            }}
          />
        </Show>

        <div class="knowledge-content relative flex min-h-0 min-w-0 flex-col overflow-auto bg-transparent [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-[var(--space-1)]">
          <Show when={!props.selectedPage && !props.openDocument}>
            <div class="wiki-empty-navigation hidden max-[761px]:flex max-[761px]:shrink-0 max-[761px]:px-4 max-[761px]:py-3">
              {navigationTitle()}
            </div>
          </Show>
          <Show when={hasPublishedPages() || Boolean(props.selectedPage || props.openDocument)}>
            <WorkspaceGenerationBanner
              generation={props.generation}
              loading={props.loading}
              hasPublishedPages={hasPublishedPages()}
              pending={props.pending}
              onGenerate={props.onGenerate}
            />
          </Show>
          <Show when={linkNotice()}>
            <p
              class="knowledge-link-notice m-0 px-4 pt-2 pb-0 text-sm text-ink-muted"
              role="status"
            >
              {linkNotice()}
            </p>
          </Show>
          <Show
            when={props.selectedPage || props.openDocument}
            fallback={
              <WorkspaceEmptyState
                loading={props.loading}
                hasPublishedPages={hasPublishedPages()}
                generation={props.generation}
                pending={props.pending}
                onGenerate={props.onGenerate}
              />
            }
          >
            <Show when={historicalRevision()}>
              {(revision) => (
                <WorkspaceHistoricalRevision
                  revision={revision()}
                  selectedPage={props.selectedPage}
                  pages={props.pages}
                  canDevelop={props.canDevelop}
                  repositoryURL={props.repositoryURL}
                  restoring={restoring()}
                  dirty={dirty()}
                  restoreError={restoreError()}
                  leading={navigationTitle()}
                  onNavigate={navigateWiki}
                  onRestore={(target) => void restoreRevision(target)}
                />
              )}
            </Show>
            <WorkspaceDocument
              documentKey={documentKey()}
              hidden={Boolean(historicalRevision())}
              projectID={props.projectID}
              pages={props.pages}
              selectedPage={props.selectedPage}
              openDocument={props.openDocument}
              generation={props.generation}
              pending={props.pending}
              canDevelop={props.canDevelop}
              repositoryURL={props.repositoryURL}
              draft={draft()}
              dirty={dirty()}
              validationHint={validationHint()}
              saveState={saveState()}
              saveError={saveError()}
              leading={navigationTitle()}
              onPageMenuRef={(element) => {
                pageMenu = element;
              }}
              onChangeDraft={changeDraft}
              onSave={() => void save()}
              onKeepDraft={keepDraft}
              onUseSavedPage={useSavedPage}
              onOpenHistory={() => void openHistory()}
              onGenerate={props.onGenerate}
              onSources={props.onSources}
              onArchive={props.onArchive}
              onMove={props.onMove}
              onIcon={props.onIcon}
              onOpenIDE={props.onOpenIDE}
              onNavigate={navigateWiki}
              onCreateTicketFromSelection={props.onCreateTicketFromSelection}
            />
          </Show>
        </div>
        <Show when={historyOpen()}>
          <WorkspaceVersionHistoryPanel
            revisions={props.revisions}
            selectedPage={props.selectedPage}
            selectedID={historyRevisionID()}
            loading={historyLoading()}
            error={historyError()}
            opener={
              pageMenu?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger") ??
              undefined
            }
            onSelect={selectHistoryRevision}
            onClose={closeHistory}
          />
        </Show>
      </div>
    </div>
  );
}
