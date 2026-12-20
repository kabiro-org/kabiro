import { bindDrag } from "@ui-sdk/core";
import { createSignal, onCleanup, Show, untrack } from "solid-js";
import { type knowledgeIcons, withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { createWaitElapsed } from "../../app/ui/wait-elapsed";
import type { StudioWindowChrome } from "../../app/ui/workspace-chrome";
import {
  createWorkspaceNavigation,
  WorkspaceNavigationToggle,
} from "../../app/ui/workspace-navigation";
import type { VoiceInputHandle } from "../../integrations/voice/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createVersionedDraft, removeLocalDraft, type VersionedDraft } from "../document-draft";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { readLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
import type {
  KnowledgeGeneration,
  KnowledgePage,
  KnowledgePageOutline,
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
  localizeWikiGenerationFailure,
  type PageSnapshot,
  pageSnapshot,
  readDraft,
  reconcileDraft,
  wikiGenerationProgress,
} from "./draft";
import { KnowledgeTree, type PageMove } from "./page-tree";
import { WikiSearch } from "./wiki-search";
import { WikiChromeBar, WorkspaceDocument } from "./workspace-document";

const [NAV_MIN, NAV_MAX, NAV_DEFAULT] = [168, 360, 224];
const clampNavWidth = (value: number) => Math.min(NAV_MAX, Math.max(NAV_MIN, value));
const readWikiNavWidth = (projectID: string): number =>
  typeof window === "undefined"
    ? NAV_DEFAULT
    : clampNavWidth(
        readLocalDraft(`wiki-width:${projectID}`, (raw) =>
          typeof raw === "number" && Number.isFinite(raw) ? raw : undefined,
        ) || NAV_DEFAULT,
      );

const generationStartTimes = new Map<string, number>();
function resolveGenerationOrigin(value: unknown): number {
  const id = String(value);
  let started = generationStartTimes.get(id);
  if (started === undefined) {
    if (generationStartTimes.size >= 64) {
      const oldest = generationStartTimes.keys().next().value;
      if (oldest !== undefined) generationStartTimes.delete(oldest);
    }
    started = Date.now();
    generationStartTimes.set(id, started);
  }
  return started;
}

const isActiveGeneration = (g: KnowledgeGeneration | undefined) =>
  g?.state === "pending" || g?.state === "running";

const generationDotClass = (state: KnowledgeGeneration["state"] | undefined) =>
  state === "pending" || state === "running"
    ? `generation-dot ${state} size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]`
    : state === "succeeded"
      ? "generation-dot succeeded size-[0.4rem] rounded-full bg-success"
      : state === "failed"
        ? "generation-dot failed size-[0.4rem] rounded-full bg-danger"
        : `generation-dot${state ? ` ${state}` : ""} size-[0.4rem] rounded-full bg-ink-faint`;

function GenerationProgressStatus(props: {
  generation: KnowledgeGeneration;
  label: string;
  compact?: boolean;
}) {
  const activeId = () => (isActiveGeneration(props.generation) ? props.generation.id : undefined);
  const elapsed = createWaitElapsed(activeId, 15_000, resolveGenerationOrigin);
  return (
    <>
      <div class="flex items-center gap-1.5">
        <span class={generationDotClass(props.generation.state)} />
        <Show
          when={props.compact}
          fallback={
            <p class="m-0" role="status">
              {props.label}
            </p>
          }
        >
          <small role="status">{props.label}</small>
        </Show>
      </div>
      <p
        class={`generation-detail m-0 text-sm text-ink-muted ${props.compact ? "max-w-[72ch] basis-full" : "max-w-[56ch]"}`}
        aria-live="polite"
      >
        {wikiGenerationProgress(props.generation, activeId() ? elapsed() : undefined)}
      </p>
    </>
  );
}

function WorkspaceGenerationBanner(props: {
  generation?: KnowledgeGeneration | undefined;
  loading: boolean;
  hasPublishedPages: boolean;
  pending: boolean;
  onGenerate(): void;
}) {
  return (
    <Show when={isActiveGeneration(props.generation) || props.generation?.state === "failed"}>
      <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <Show when={isActiveGeneration(props.generation) ? props.generation : undefined}>
          {(generation) => (
            <GenerationProgressStatus
              generation={generation()}
              label={t("knowledge.wikiUpdating")}
              compact
            />
          )}
        </Show>
        <Show when={props.generation?.failure}>
          {(failure) => (
            <div class="knowledge-update-error block min-w-0 basis-full">
              <p class="m-0 basis-full text-sm text-danger" role="alert">
                {t(
                  props.loading
                    ? "knowledge.wikiUpdateFailed"
                    : props.hasPublishedPages
                      ? "knowledge.wikiUpdateFailedRetained"
                      : "knowledge.wikiCreationFailed",
                )}
              </p>
              <Collapsible class="mt-2 text-xs text-ink-muted">
                <CollapsibleTrigger class="text-xs text-ink-muted">
                  {t("knowledge.wikiUpdateDetails")}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <pre class="m-0 mt-2 font-mono text-xs leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {localizeWikiGenerationFailure(failure())}
                  </pre>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          )}
        </Show>
        <Show when={props.generation?.state === "failed"}>
          <button
            type="button"
            class="quiet-button"
            disabled={props.pending}
            onClick={() => props.onGenerate()}
          >
            {t(
              props.hasPublishedPages ? "knowledge.wikiRetryUpdate" : "knowledge.wikiRetryCreation",
            )}
          </button>
        </Show>
      </div>
    </Show>
  );
}

export type KnowledgeWorkspaceProps = {
  windowChrome?: StudioWindowChrome | undefined;
  pages: KnowledgePageOutline[];
  selectedPage?: KnowledgePage | undefined;
  loading: boolean;
  documents: RepositoryDocument[];
  openDocument?: OpenRepositoryDocument | undefined;
  generation?: KnowledgeGeneration | undefined;
  searchResults: KnowledgeSearchResult[];
  searchQuery: string;
  pending: boolean;
  projectID: string;
  userID: string;
  repositoryURL: string;
  canDevelop: boolean;
  drafts: Map<string, KnowledgeDraft>;
  onSelectPage(pageID: string): void;
  onPrefetchPage?: ((pageID: string) => void) | undefined;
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
  onSources(pageID: string): Promise<Array<{ path: string; commitSha: string }>>;
  onArchive(): void;
  onMove(move: PageMove): Promise<void>;
  onIcon(icon: (typeof knowledgeIcons)[number]): Promise<void>;
  onOpenIDE(): void;
  onCreateTicketFromSelection?: ((selectedText: string, pageTitle?: string) => void) | undefined;
};

export function KnowledgeWorkspace(props: KnowledgeWorkspaceProps) {
  const draftStore = untrack(() => props.drafts);
  const hasPublishedPages = () => props.pages.some((p) => p.state === "active");
  const documentKey = () =>
    `${props.userID}:${props.projectID}:${props.openDocument ? `document:${props.openDocument.path}` : `page:${props.selectedPage?.id ?? "none"}`}`;
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [linkNotice, setLinkNotice] = createSignal("");
  const [compareOpen, setCompareOpen] = scopedSignal(documentKey, () => false);
  const [navWidth, setNavWidth] = createSignal(() => readWikiNavWidth(props.projectID));
  let navigationRoot: HTMLDivElement | undefined;
  let sidebar: HTMLElement | undefined;
  let bodyEditor: DocumentEditorHandle | undefined;
  let headerVoiceHandle: VoiceInputHandle | undefined;
  let activeDraftKey: string | undefined;
  let activeDrag: (() => void) | undefined;
  onCleanup(() => activeDrag?.());

  const updateNavWidth = (value: number) => {
    const next = clampNavWidth(value);
    setNavWidth(next);
    writeLocalDraft(`wiki-width:${props.projectID}`, next);
  };

  const readyPageSnapshot = (page: KnowledgePage | undefined) =>
    !page || (page.currentRevisionId && !page.currentRevision) ? undefined : pageSnapshot(page);

  function storeDraft(key: string, current: KnowledgeDraft | undefined) {
    if (current && draftDirty(current)) {
      draftStore.set(key, current);
      writeLocalDraft(`wiki-draft:${key}`, current, () => {
        if (activeDraftKey === key) draftState.setError(t("knowledge.wikiStorageUnavailable"));
      });
    } else {
      draftStore.delete(key);
      removeLocalDraft(`wiki-draft:${key}`);
    }
  }

  const canSave = (cur: KnowledgeDraft | undefined) =>
    Boolean(
      cur &&
        !props.openDocument &&
        !cur.conflict &&
        draftDirty(cur) &&
        cur.title.trim() &&
        cur.body.trim(),
    );

  const draftState: VersionedDraft<KnowledgeDraft | undefined, PageSnapshot | undefined> =
    createVersionedDraft<KnowledgeDraft | undefined, PageSnapshot | undefined, KnowledgeSave>({
      autosaveMs: 750,
      activeKey: () => activeDraftKey,
      initialValue: undefined,
      initialBase: undefined,
      isDirty: (val) => Boolean(val && draftDirty(val)),
      canAutosave: () =>
        canSave(untrack(draftState.value)) && untrack(draftState.phase) !== "failed",
      canSave: (submitted) => Boolean(submitted && canSave(submitted)),
      persistLocal: (key, val) => storeDraft(key, val),
      onDispose: () => {
        if (activeDraftKey) storeDraft(activeDraftKey, untrack(draftState.value));
      },
      save: async (submitted) => {
        if (!submitted) throw new Error(t("knowledge.wikiSaveFailed"));
        return props.onSavePage(
          submitted.base.id,
          submitted.base.version,
          submitted.title,
          submitted.body,
        );
      },
      onSaved: (saved, { key }, isActive) => {
        const current = isActive ? untrack(draftState.value) : draftStore.get(key);
        if (!current) return;
        const acknowledged = acknowledgeDraft(current, {
          id: saved.id,
          version: saved.version,
          title: saved.title,
          body: withoutRepeatedTitle(saved.body, saved.title),
        });
        storeDraft(key, acknowledged);
        if (!isActive) return;
        return {
          base: acknowledged.base,
          value: acknowledged,
          phase: current.base.version > saved.version ? "idle" : "saved",
          reschedule: draftDirty(acknowledged),
        };
      },
      onError: (cause, _sub, isActive) => {
        if (!isActive) return;
        const snap = readyPageSnapshot(props.selectedPage);
        const cur = untrack(draftState.value);
        if (snap && cur)
          draftState.setValue(reconcileDraft(cur, snap), { schedule: false, markDirty: false });
        return {
          error:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("knowledge.wikiSaveFailed"),
          phase: "failed",
        };
      },
    });

  const draft = draftState.value;
  const saveState = (): "idle" | "saving" | "saved" | "failed" => {
    const p = draftState.phase();
    return p === "saving" || p === "saved" || p === "failed" ? p : "idle";
  };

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

  const validationHint = () => {
    const cur = draft();
    if (!cur || props.openDocument) return "";
    const [noTitle, noBody] = [!cur.title.trim(), !cur.body.trim()];
    return noTitle && noBody
      ? t("knowledge.wikiValidationTitleAndBodyRequired")
      : noTitle
        ? t("knowledge.wikiValidationTitleRequired")
        : noBody
          ? t("knowledge.wikiValidationBodyRequired")
          : "";
  };

  const hydrateDraft = (key: string, incoming: PageSnapshot | undefined) => {
    const retained = draftStore.get(key) ?? readDraft(key);
    return !incoming
      ? retained
      : retained
        ? reconcileDraft(retained, incoming)
        : draftFrom(incoming);
  };

  function syncIncomingPage(key: string, incoming: PageSnapshot) {
    const current = untrack(draft);
    if (!current) {
      const hydrated = hydrateDraft(key, incoming);
      return draftState.replace(hydrated, hydrated?.base, "idle");
    }
    if (current.base.id !== incoming.id) return;
    const submitted = draftState.inFlight(key)?.value;
    const ownWrite =
      submitted &&
      incoming.version === submitted.base.version + 1 &&
      incoming.title === submitted.title &&
      incoming.body === submitted.body;
    const next = ownWrite ? acknowledgeDraft(current, incoming) : reconcileDraft(current, incoming);
    if (next !== current)
      draftState.setValue(next, {
        markDirty: false,
        schedule: untrack(saveState) !== "failed" && canSave(next),
      });
  }

  createChangeEffect(
    () => [documentKey(), props.openDocument, readyPageSnapshot(props.selectedPage)] as const,
    ([key, openDoc, incoming]) => {
      if (key !== activeDraftKey) {
        draftState.cancel();
        if (activeDraftKey) storeDraft(activeDraftKey, untrack(draft));
        activeDraftKey = key;
        const hydrated = hydrateDraft(key, openDoc ? undefined : incoming);
        draftState.replace(hydrated, hydrated?.base, draftState.inFlight(key) ? "saving" : "idle");
        if (hydrated && canSave(hydrated)) draftState.schedule();
        setLinkNotice("");
        return;
      }
      if (!openDoc && incoming) syncIncomingPage(key, incoming);
    },
  );

  function navigateWiki(href: string) {
    const slug = /^#wiki\/([a-z0-9-]+)$/.exec(href)?.[1];
    if (!slug) return false;
    const page = props.pages.find((p) => p.slug === slug && p.state === "active");
    if (page) {
      setLinkNotice("");
      props.onSelectPage(page.id);
    } else setLinkNotice(t("knowledge.wikiPageUnavailable"));
    return true;
  }

  const isFailed = () => props.generation?.state === "failed";

  return (
    <div
      ref={navigationRoot}
      class="wiki-workspace-container workspace-navigation-container relative col-span-full flex h-full min-h-0 min-w-0 flex-col @max-[760px]/workspace:[&_.workspace-navigation-trigger]:inline-flex"
    >
      <WikiChromeBar
        workspace={props}
        windowChrome={props.windowChrome}
        documentKey={documentKey()}
        draft={draft()}
        dirty={draftState.dirty()}
        saveState={saveState()}
        saveError={draftState.error()}
        leading={navigationTitle()}
        onToggleCompare={() => setCompareOpen((open) => !open)}
        onVoiceHandle={(h) => {
          headerVoiceHandle = h;
        }}
        onInsertTranscript={(text) => bodyEditor?.insertText(text)}
      />
      <div
        class="knowledge-workspace col-span-full grid min-h-0 min-w-0 flex-1 grid-cols-[var(--wiki-nav-width,14rem)_var(--space-1)_minmax(0,1fr)] @max-[760px]/workspace:grid-cols-[minmax(0,1fr)] @max-[760px]/workspace:grid-rows-[minmax(0,1fr)] @max-[760px]/workspace:[&_.workspace-action-leading]:flex"
        style={{ "--wiki-nav-width": `${navWidth()}px` }}
      >
        <aside
          ref={sidebar}
          id={navigation.id}
          class="knowledge-navigation flex min-h-0 flex-col border-r border-line-subtle bg-subpane @max-[760px]/workspace:absolute @max-[760px]/workspace:top-[var(--navigation-menu-top,var(--space-12))] @max-[760px]/workspace:left-[var(--navigation-menu-left,var(--space-3))] @max-[760px]/workspace:z-[var(--layer-menu)] @max-[760px]/workspace:hidden @max-[760px]/workspace:max-h-[var(--navigation-menu-height,calc(100%-var(--space-12)))] @max-[760px]/workspace:w-[min(20rem,calc(100%-var(--space-4)))] @max-[760px]/workspace:overflow-auto @max-[760px]/workspace:overscroll-contain @max-[760px]/workspace:rounded-md @max-[760px]/workspace:glass-document-popover @max-[760px]/workspace:[scrollbar-color:var(--line-strong)_transparent] @max-[760px]/workspace:data-[navigation-open=true]:flex"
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
            onSelectPage={(id) => {
              props.onSelectPage(id);
              navigation.close(true);
            }}
            onPrefetchPage={props.onPrefetchPage}
            onOpenDocument={(path) => {
              props.onOpenDocument(path);
              navigation.close(true);
            }}
            onMove={props.onMove}
            onLoadDocuments={props.onLoadDocuments}
          />
        </aside>
        {/* biome-ignore lint/a11y/useSemanticElements: An adjustable window splitter is not a document rule. */}
        <div
          class="wiki-navigation-resize cursor-col-resize touch-none bg-transparent hover:bg-river-deep focus-visible:bg-river-deep @max-[760px]/workspace:hidden"
          role="separator"
          tabindex="0"
          aria-label={t("knowledge.wikiNavigationWidth")}
          aria-orientation="vertical"
          aria-valuemin={NAV_MIN}
          aria-valuemax={NAV_MAX}
          aria-valuenow={navWidth()}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            activeDrag?.();
            const [startWidth, startX] = [navWidth(), event.clientX];
            activeDrag = bindDrag(event.currentTarget, event, {
              cancelOnEscape: true,
              onMove: (sample) => updateNavWidth(startWidth + sample.x - startX),
              onEnd: (_endEvent, canceled) => {
                activeDrag = undefined;
                if (canceled) updateNavWidth(startWidth);
              },
            });
          }}
          onKeyDown={(event) => {
            const next =
              event.key === "ArrowLeft"
                ? navWidth() - 16
                : event.key === "ArrowRight"
                  ? navWidth() + 16
                  : event.key === "Home"
                    ? NAV_MIN
                    : event.key === "End"
                      ? NAV_MAX
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            updateNavWidth(next);
          }}
        />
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
              <div class="empty-workspace">
                <Icon name="knowledge" />
                <Show
                  when={!props.loading}
                  fallback={<p role="status">{t("knowledge.wikiLoading")}</p>}
                >
                  <Show
                    when={!hasPublishedPages()}
                    fallback={<p>{t("knowledge.wikiChoosePage")}</p>}
                  >
                    <Show
                      when={isActiveGeneration(props.generation) ? props.generation : undefined}
                    >
                      {(generation) => (
                        <GenerationProgressStatus
                          generation={generation()}
                          label={t("knowledge.wikiGenerating")}
                        />
                      )}
                    </Show>
                    <Show when={isFailed()}>
                      <p class="m-0 text-danger" role="alert">
                        {t("knowledge.wikiCreationFailed")}
                      </p>
                      <Show when={props.generation?.failure}>
                        {(failure) => (
                          <p class="m-0 max-w-[56ch] text-sm text-ink-muted">
                            {localizeWikiGenerationFailure(failure())}
                          </p>
                        )}
                      </Show>
                      <button
                        type="button"
                        class="workspace-action"
                        data-primary="true"
                        disabled={props.pending}
                        onClick={() => props.onGenerate()}
                      >
                        {t("knowledge.wikiRetryCreation")}
                      </button>
                    </Show>
                    <Show when={!isActiveGeneration(props.generation) && !isFailed()}>
                      <p>{t("knowledge.wikiGeneratePrompt")}</p>
                      <button
                        type="button"
                        class="workspace-action"
                        data-primary="true"
                        disabled={props.pending}
                        onClick={() => props.onGenerate()}
                      >
                        {t("knowledge.wikiCreateProject")}
                      </button>
                    </Show>
                  </Show>
                </Show>
              </div>
            }
          >
            <WorkspaceDocument
              workspace={props}
              documentKey={documentKey()}
              draft={draft()}
              validationHint={validationHint()}
              saveState={saveState()}
              saveError={draftState.error()}
              compareOpen={compareOpen()}
              onCompareOpenChange={setCompareOpen}
              onBodyEditor={(h) => {
                bodyEditor = h;
              }}
              onTriggerVoice={() => headerVoiceHandle?.toggle()}
              onChangeDraft={(field, value) => {
                if (untrack(saveState) === "failed") draftState.markIdle();
                const cur = untrack(draft);
                if (cur) draftState.setValue({ ...cur, [field]: value });
              }}
              onSave={() => void draftState.save()}
              onKeepDraft={() => {
                const snap = readyPageSnapshot(props.selectedPage);
                const cur = untrack(draft);
                if (!snap || !cur) return;
                draftState.replace({ ...cur, base: snap, conflict: false }, snap, "dirty");
                draftState.schedule();
              }}
              onUseSavedPage={() => {
                const snap = readyPageSnapshot(props.selectedPage);
                if (snap) draftState.replace(draftFrom(snap), snap, "idle");
              }}
              onNavigate={navigateWiki}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}
