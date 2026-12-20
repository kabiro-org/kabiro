import { createSignal, Show, untrack } from "solid-js";
import { type knowledgeIcons, withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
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
import { writeLocalDraft } from "../local-draft";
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

const isActiveGen = (g: KnowledgeGeneration | undefined) =>
  g?.state === "pending" || g?.state === "running";

function GenerationBanner(props: {
  generation?: KnowledgeGeneration | undefined;
  hasPublishedPages: boolean;
  pending: boolean;
  onGenerate(): void;
}) {
  return (
    <Show when={isActiveGen(props.generation) || props.generation?.state === "failed"}>
      <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2 text-sm">
        <Show when={isActiveGen(props.generation) ? props.generation : undefined}>
          {(gen) => (
            <div class="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
              <span class="size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]" />
              <strong>
                {t(props.hasPublishedPages ? "knowledge.wikiUpdating" : "knowledge.wikiGenerating")}
              </strong>
              <span class="text-ink-muted">{wikiGenerationProgress(gen())}</span>
            </div>
          )}
        </Show>
        <Show when={props.generation?.state === "failed"}>
          <p class="m-0 text-danger" role="alert">
            {t(
              props.hasPublishedPages
                ? "knowledge.wikiUpdateFailedRetained"
                : "knowledge.wikiCreationFailed",
            )}
            {props.generation?.failure
              ? ` — ${localizeWikiGenerationFailure(props.generation.failure)}`
              : ""}
          </p>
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
  const hasPublished = () => props.pages.some((p) => p.state === "active");
  const documentKey = () =>
    `${props.userID}:${props.projectID}:${props.openDocument ? `document:${props.openDocument.path}` : `page:${props.selectedPage?.id ?? "none"}`}`;
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [linkNotice, setLinkNotice] = createSignal("");
  let navRoot: HTMLDivElement | undefined;
  let sidebar: HTMLElement | undefined;
  let bodyEditor: DocumentEditorHandle | undefined;
  let voiceHandle: VoiceInputHandle | undefined;
  let activeKey: string | undefined;

  const readySnap = (page: KnowledgePage | undefined) =>
    !page || (page.currentRevisionId && !page.currentRevision) ? undefined : pageSnapshot(page);

  function storeDraft(key: string, cur: KnowledgeDraft | undefined) {
    if (cur && draftDirty(cur)) {
      draftStore.set(key, cur);
      writeLocalDraft(`wiki-draft:${key}`, cur, () => {
        if (activeKey === key) draftState.setError(t("knowledge.wikiStorageUnavailable"));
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
      activeKey: () => activeKey,
      initialValue: undefined,
      initialBase: undefined,
      isDirty: (v) => Boolean(v && draftDirty(v)),
      canAutosave: () =>
        canSave(untrack(draftState.value)) && untrack(draftState.phase) !== "failed",
      canSave: (s) => Boolean(s && canSave(s)),
      persistLocal: storeDraft,
      onDispose: () => activeKey && storeDraft(activeKey, untrack(draftState.value)),
      save: async (s) => {
        if (!s) throw new Error(t("knowledge.wikiSaveFailed"));
        return props.onSavePage(s.base.id, s.base.version, s.title, s.body);
      },
      onSaved: (saved, { key }, isActive) => {
        const cur = isActive ? untrack(draftState.value) : draftStore.get(key);
        if (!cur) return;
        const ack = acknowledgeDraft(cur, {
          id: saved.id,
          version: saved.version,
          title: saved.title,
          body: withoutRepeatedTitle(saved.body, saved.title),
        });
        storeDraft(key, ack);
        if (!isActive) return;
        return {
          base: ack.base,
          value: ack,
          phase: cur.base.version > saved.version ? "idle" : "saved",
          reschedule: draftDirty(ack),
        };
      },
      onError: (cause, _sub, isActive) => {
        if (!isActive) return;
        const [snap, cur] = [readySnap(props.selectedPage), untrack(draftState.value)];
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
    root: () => navRoot,
    panel: () => sidebar,
    breakpoint: 760,
  });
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
  const hydrate = (key: string, incoming: PageSnapshot | undefined) => {
    const retained = draftStore.get(key) ?? readDraft(key);
    return !incoming
      ? retained
      : retained
        ? reconcileDraft(retained, incoming)
        : draftFrom(incoming);
  };
  const syncIncoming = (key: string, incoming: PageSnapshot) => {
    const cur = untrack(draft);
    if (!cur) {
      const h = hydrate(key, incoming);
      return draftState.replace(h, h?.base, "idle");
    }
    if (cur.base.id !== incoming.id) return;
    const sub = draftState.inFlight(key)?.value;
    const own =
      sub &&
      incoming.version === sub.base.version + 1 &&
      incoming.title === sub.title &&
      incoming.body === sub.body;
    const next = own ? acknowledgeDraft(cur, incoming) : reconcileDraft(cur, incoming);
    if (next !== cur)
      draftState.setValue(next, {
        markDirty: false,
        schedule: untrack(saveState) !== "failed" && canSave(next),
      });
  };

  createChangeEffect(
    () => [documentKey(), props.openDocument, readySnap(props.selectedPage)] as const,
    ([key, openDoc, incoming]) => {
      if (key !== activeKey) {
        draftState.cancel();
        if (activeKey) storeDraft(activeKey, untrack(draft));
        activeKey = key;
        const h = hydrate(key, openDoc ? undefined : incoming);
        draftState.replace(h, h?.base, draftState.inFlight(key) ? "saving" : "idle");
        if (h && canSave(h)) draftState.schedule();
        return setLinkNotice("");
      }
      if (!openDoc && incoming) syncIncoming(key, incoming);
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

  return (
    <div
      ref={navRoot}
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
        leading={
          <WorkspaceNavigationToggle
            navigation={navigation}
            label={t("knowledge.wikiBrowsePages")}
            title={t("knowledge.wikiPages")}
          />
        }
        onVoiceHandle={(h) => {
          voiceHandle = h;
        }}
        onInsertTranscript={(text) => bodyEditor?.insertText(text)}
      />
      <div class="knowledge-workspace col-span-full grid min-h-0 min-w-0 flex-1 grid-cols-[14rem_minmax(0,1fr)] @max-[760px]/workspace:grid-cols-[minmax(0,1fr)]">
        <aside
          ref={sidebar}
          id={navigation.id}
          class="knowledge-navigation flex min-h-0 flex-col border-r border-line-subtle bg-subpane @max-[760px]/workspace:absolute @max-[760px]/workspace:top-[var(--navigation-menu-top,var(--space-12))] @max-[760px]/workspace:left-[var(--navigation-menu-left,var(--space-3))] @max-[760px]/workspace:z-[var(--layer-menu)] @max-[760px]/workspace:hidden @max-[760px]/workspace:max-h-[var(--navigation-menu-height,calc(100%-var(--space-12)))] @max-[760px]/workspace:w-[min(20rem,calc(100%-var(--space-4)))] @max-[760px]/workspace:overflow-auto @max-[760px]/workspace:rounded-md @max-[760px]/workspace:glass-document-popover @max-[760px]/workspace:data-[navigation-open=true]:flex"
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
            onSelect={(r) => {
              if (r.kind === "page") props.onSelectPage(r.id);
              else if (props.canDevelop) props.onOpenDocument(r.path);
              setSearchOpen(false);
              navigation.close(true);
            }}
          />
        </Show>
        <div class="knowledge-content relative flex min-h-0 min-w-0 flex-col overflow-auto bg-transparent [&_.markdown-body_a]:text-river-deep">
          <GenerationBanner
            generation={props.generation}
            hasPublishedPages={hasPublished()}
            pending={props.pending}
            onGenerate={props.onGenerate}
          />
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
                  <Show when={!hasPublished()} fallback={<p>{t("knowledge.wikiChoosePage")}</p>}>
                    <Show
                      when={!isActiveGen(props.generation) && props.generation?.state !== "failed"}
                    >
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
              onBodyEditor={(h) => {
                bodyEditor = h;
              }}
              onTriggerVoice={() => voiceHandle?.toggle()}
              onChangeDraft={(field, value) => {
                if (untrack(saveState) === "failed") draftState.markIdle();
                const cur = untrack(draft);
                if (cur) draftState.setValue({ ...cur, [field]: value });
              }}
              onSave={() => void draftState.save()}
              onKeepDraft={() => {
                const [snap, cur] = [readySnap(props.selectedPage), untrack(draft)];
                if (!snap || !cur) return;
                draftState.replace({ ...cur, base: snap, conflict: false }, snap, "dirty");
                draftState.schedule();
              }}
              onUseSavedPage={() => {
                const snap = readySnap(props.selectedPage);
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
