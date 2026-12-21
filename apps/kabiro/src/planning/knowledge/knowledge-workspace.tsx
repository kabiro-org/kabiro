import { createSignal, onCleanup, Show, untrack } from "solid-js";
import { withoutRepeatedTitle } from "#domain/knowledge";
import { useDesktopShell, useStudioWindowChrome } from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import {
  createWorkspaceNavigation,
  WorkspaceNavigationToggle,
} from "../../app/ui/workspace-navigation";
import type { VoiceInputHandle } from "../../integrations/voice/voice-input";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createAutosave, type DocumentSavePhase } from "../document-draft";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { removeLocalDraft, writeLocalDraft } from "../local-draft";
import type {
  KnowledgeGeneration,
  KnowledgePage,
  KnowledgeSave,
  OpenRepositoryDocument,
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
import { repositoryBrowserURL } from "./source-link";
import { createKnowledgeState } from "./state";
import { WikiSearch } from "./wiki-search";
import { WikiChromeBar, WorkspaceDocument } from "./workspace-document";

const isActiveGen = (g: KnowledgeGeneration | undefined) =>
  g?.state === "pending" || g?.state === "running";

export type KnowledgeDocumentHost = {
  readonly projectID: string;
  readonly repositoryURL: string;
  readonly canDevelop: boolean;
  readonly pending: boolean;
  readonly selectedPage: KnowledgePage | undefined;
  readonly openDocument: OpenRepositoryDocument | undefined;
  readonly generation: KnowledgeGeneration | undefined;
  onOpenIDE(): void;
  onGenerate(): void;
  onArchive(): void;
  onCreateTicketFromSelection(selectedText: string, pageTitle?: string): void;
};

export function KnowledgeWorkspace(props: { projectID: string }) {
  const {
    bootstrap,
    board,
    permissions,
    pending,
    mutate,
    setError,
    routePageID,
    nav,
    commands: { project, space },
  } = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const knowledge = createKnowledgeState({
    projectID: () => props.projectID,
    pageID: routePageID,
    canDevelop: permissions.canDevelopProject,
    mutate,
    onError: setError,
  });

  const userID = bootstrap.session.user.id;
  const canDevelop = () => permissions.canDevelopProject();
  const pages = () => knowledge.pages() ?? [];
  const selectedPage = () => knowledge.page();
  const openDocument = () => knowledge.document();
  const generation = () => knowledge.generation();
  const repositoryURL = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", bootstrap.forgeOrigins) ??
    "";
  const selectPage = (pageID: string) => {
    knowledge.clearDocument();
    void nav.navigateTo({ view: "knowledge", projectID: props.projectID, pageID });
  };
  const openDoc = async (path: string) => {
    if (await knowledge.openDocument(path))
      void nav.navigateTo({ view: "knowledge", projectID: props.projectID });
  };
  const triggerGenerate = () => void mutate(knowledge.generate);
  const triggerArchive = async () => {
    if (await knowledge.archive())
      void nav.navigateTo({ view: "knowledge", projectID: props.projectID });
  };
  const movePage = async (input: PageMove) => {
    const page = pages().find((e) => e.id === input.pageId);
    if (!page || !props.projectID) throw new Error(t("desktop.wikiPageNotFound"));
    await rpc.movePlanningKnowledgePage({
      ...input,
      projectId: props.projectID,
      expectedVersion: page.version,
    });
    await Promise.all([knowledge.outlineQuery.reload(), knowledge.pageQuery.reload()]);
  };
  const createTicketFromSelection = (text: string, pageTitle?: string) => {
    const firstLine = (
      text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ?? text.trim()
    )
      .replace(/^[-*•#>\d.\s[\]xX]+/, "")
      .trim()
      .slice(0, 140);
    const body = pageTitle
      ? `${text.trim()}\n\n${t("desktop.createdFromWiki", { pageTitle })}`
      : text.trim();
    project.openTicketDraft({
      id: crypto.randomUUID(),
      title: firstLine || t("desktop.followUpFromWiki"),
      description: body.slice(0, 10_000),
    });
  };
  const docHost: KnowledgeDocumentHost = {
    get projectID() {
      return props.projectID;
    },
    get repositoryURL() {
      return repositoryURL();
    },
    get canDevelop() {
      return canDevelop();
    },
    get pending() {
      return pending();
    },
    get selectedPage() {
      return selectedPage();
    },
    get openDocument() {
      return openDocument();
    },
    get generation() {
      return generation();
    },
    onOpenIDE: () => void space.openPersonalIDE(false),
    onGenerate: triggerGenerate,
    onArchive: () => void triggerArchive(),
    onCreateTicketFromSelection: createTicketFromSelection,
  };

  const draftStore = knowledge.drafts;
  const hasPublished = () => pages().some((p) => p.state === "active");
  const documentKey = () =>
    `${userID}:${props.projectID}:${openDocument() ? `document:${openDocument()?.path}` : `page:${selectedPage()?.id ?? "none"}`}`;
  const [draft, setDraft] = createSignal<KnowledgeDraft | undefined>();
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [linkNotice, setLinkNotice] = createSignal("");
  let navRoot: HTMLDivElement | undefined;
  let sidebar: HTMLElement | undefined;
  let bodyEditor: DocumentEditorHandle | undefined;
  let voiceHandle: VoiceInputHandle | undefined;
  let activeKey: string | undefined;

  const readySnap = (page: KnowledgePage | undefined) => (page ? pageSnapshot(page) : undefined);
  const canSave = (cur: KnowledgeDraft | undefined) =>
    Boolean(
      cur &&
        !openDocument() &&
        !cur.conflict &&
        draftDirty(cur) &&
        cur.title.trim() &&
        cur.body.trim(),
    );

  function storeDraft(key: string, cur: KnowledgeDraft | undefined) {
    if (cur && draftDirty(cur)) {
      draftStore.set(key, cur);
      writeLocalDraft(`wiki-draft:${key}`, cur, () => {
        if (activeKey === key) autosave.setError(t("knowledge.wikiStorageUnavailable"));
      });
    } else {
      draftStore.delete(key);
      removeLocalDraft(`wiki-draft:${key}`);
    }
  }

  const autosave = createAutosave<KnowledgeDraft>(750, saveDraft);
  onCleanup(() => activeKey && storeDraft(activeKey, untrack(draft)));

  function commitDraft(
    key: string,
    next: KnowledgeDraft | undefined,
    phase?: DocumentSavePhase,
    error = "",
  ) {
    setDraft(next);
    storeDraft(key, next);
    if (phase) autosave.setPhase(phase, error);
  }

  function settleSave(key: string, saved: KnowledgeSave): boolean {
    const isActive = activeKey === key;
    const latest = isActive ? untrack(draft) : draftStore.get(key);
    if (!latest) return false;
    const ack = acknowledgeDraft(latest, {
      id: saved.id,
      version: saved.version,
      title: saved.title,
      body: withoutRepeatedTitle(saved.body, saved.title),
    });
    storeDraft(key, ack);
    if (!isActive) return false;
    const reschedule = draftDirty(ack);
    setDraft(ack);
    autosave.setPhase(
      reschedule ? "dirty" : latest.base.version > saved.version ? "idle" : "saved",
    );
    return reschedule;
  }

  async function saveDraft() {
    const [key, cur] = [activeKey, untrack(draft)];
    if (!key || !cur || !canSave(cur)) return;
    let reschedule = false;
    await autosave.run(key, cur, async () => {
      try {
        const saved = await knowledge.save(cur.base.id, cur.base.version, cur.title, cur.body);
        reschedule = settleSave(key, saved);
      } catch (cause) {
        if (activeKey !== key) return;
        const [snap, latest] = [readySnap(selectedPage()), untrack(draft)];
        commitDraft(
          key,
          snap && latest ? reconcileDraft(latest, snap) : latest,
          "failed",
          cause instanceof Error ? plainErrorMessage(cause.message) : t("knowledge.wikiSaveFailed"),
        );
      }
    });
    if (reschedule && activeKey === key && canSave(untrack(draft))) autosave.schedule();
  }

  const saveState = (): "idle" | "saving" | "saved" | "failed" => {
    const p = autosave.phase();
    return p === "saving" || p === "saved" || p === "failed" ? p : "idle";
  };
  const dirty = () => Boolean(draft() && draftDirty(draft() as KnowledgeDraft));
  const navigation = createWorkspaceNavigation({
    root: () => navRoot,
    panel: () => sidebar,
    breakpoint: 760,
  });
  const validationHint = () => {
    const cur = draft();
    if (!cur || openDocument()) return "";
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

  function syncIncoming(key: string, incoming: PageSnapshot) {
    const cur = untrack(draft);
    if (!cur) return commitDraft(key, hydrate(key, incoming), "idle");
    if (cur.base.id !== incoming.id) return;
    const sub = autosave.inFlight(key);
    const own =
      sub &&
      incoming.version === sub.base.version + 1 &&
      incoming.title === sub.title &&
      incoming.body === sub.body;
    const next = own ? acknowledgeDraft(cur, incoming) : reconcileDraft(cur, incoming);
    if (next === cur) return;
    commitDraft(key, next);
    if (untrack(saveState) !== "failed" && canSave(next)) autosave.schedule();
  }

  createChangeEffect(
    () => [documentKey(), openDocument(), readySnap(selectedPage())] as const,
    ([key, openDoc, incoming]) => {
      if (key !== activeKey) {
        autosave.cancel();
        if (activeKey) storeDraft(activeKey, untrack(draft));
        activeKey = key;
        const h = hydrate(key, openDoc ? undefined : incoming);
        commitDraft(key, h, autosave.inFlight(key) ? "saving" : "idle");
        if (h && canSave(h)) autosave.schedule();
        return setLinkNotice("");
      }
      if (!openDoc && incoming) syncIncoming(key, incoming);
    },
  );

  function navigateWiki(href: string) {
    const slug = /^#wiki\/([a-z0-9-]+)$/.exec(href)?.[1];
    if (!slug) return false;
    const page = pages().find((p) => p.slug === slug && p.state === "active");
    if (page) {
      setLinkNotice("");
      selectPage(page.id);
    } else setLinkNotice(t("knowledge.wikiPageUnavailable"));
    return true;
  }

  return (
    <div
      ref={navRoot}
      class="wiki-workspace-container workspace-navigation-container relative col-span-full flex h-full min-h-0 min-w-0 flex-col @max-[760px]/workspace:[&_.workspace-navigation-trigger]:inline-flex"
    >
      <WikiChromeBar
        workspace={docHost}
        windowChrome={windowChrome()}
        documentKey={documentKey()}
        draft={draft()}
        dirty={dirty()}
        saveState={saveState()}
        saveError={autosave.error()}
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
            pages={pages()}
            documents={canDevelop() ? knowledge.documents() : []}
            canDevelop={canDevelop()}
            onSearch={() => {
              navigation.close();
              setSearchOpen(true);
            }}
            selectedPageID={selectedPage()?.id}
            selectedDocumentPath={openDocument()?.path}
            onSelectPage={(id) => {
              selectPage(id);
              navigation.close(true);
            }}
            onOpenDocument={(path) => {
              void openDoc(path);
              navigation.close(true);
            }}
            onMove={movePage}
            onLoadDocuments={knowledge.loadDocuments}
          />
        </aside>
        <Show when={searchOpen()}>
          <WikiSearch
            query={knowledge.query()}
            results={knowledge.results()}
            canDevelop={canDevelop()}
            onSearch={(q) => knowledge.search(q)}
            onClose={() => {
              setSearchOpen(false);
              navigation.close(true);
            }}
            onSelect={(r) => {
              if (r.kind === "page") selectPage(r.id);
              else if (canDevelop()) void openDoc(r.path);
              setSearchOpen(false);
              navigation.close(true);
            }}
          />
        </Show>
        <div class="knowledge-content relative flex min-h-0 min-w-0 flex-col overflow-auto bg-transparent [&_.markdown-body_a]:text-river-deep">
          <Show when={isActiveGen(generation()) || generation()?.state === "failed"}>
            <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2 text-sm">
              <Show when={isActiveGen(generation()) ? generation() : undefined}>
                {(gen) => (
                  <div class="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
                    <span class="size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]" />
                    <strong>
                      {t(hasPublished() ? "knowledge.wikiUpdating" : "knowledge.wikiGenerating")}
                    </strong>
                    <span class="text-ink-muted">{wikiGenerationProgress(gen())}</span>
                  </div>
                )}
              </Show>
              <Show when={generation()?.state === "failed"}>
                <p class="m-0 text-danger" role="alert">
                  {t(
                    hasPublished()
                      ? "knowledge.wikiUpdateFailedRetained"
                      : "knowledge.wikiCreationFailed",
                  )}
                  {generation()?.failure
                    ? ` — ${localizeWikiGenerationFailure(generation()?.failure ?? "")}`
                    : ""}
                </p>
                <Button
                  variant="quiet"
                  size="md"
                  disabled={Boolean(pending())}
                  onClick={triggerGenerate}
                >
                  {t(hasPublished() ? "knowledge.wikiRetryUpdate" : "knowledge.wikiRetryCreation")}
                </Button>
              </Show>
            </div>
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
            when={selectedPage() || openDocument()}
            fallback={
              <div class="empty-workspace">
                <Icon name="knowledge" />
                <Show
                  when={!knowledge.loading()}
                  fallback={<p role="status">{t("knowledge.wikiLoading")}</p>}
                >
                  <Show when={!hasPublished()} fallback={<p>{t("knowledge.wikiChoosePage")}</p>}>
                    <Show when={!isActiveGen(generation()) && generation()?.state !== "failed"}>
                      <p>{t("knowledge.wikiGeneratePrompt")}</p>
                      <button
                        type="button"
                        class="workspace-action"
                        data-primary="true"
                        disabled={pending()}
                        onClick={triggerGenerate}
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
              workspace={docHost}
              documentKey={documentKey()}
              draft={draft()}
              validationHint={validationHint()}
              saveState={saveState()}
              saveError={autosave.error()}
              onBodyEditor={(h) => {
                bodyEditor = h;
              }}
              onTriggerVoice={() => voiceHandle?.toggle()}
              onChangeDraft={(field, value) => {
                if (untrack(saveState) === "failed") autosave.setPhase("idle");
                const cur = untrack(draft);
                if (!cur || !activeKey) return;
                const next = { ...cur, [field]: value };
                commitDraft(activeKey, next);
                autosave.markDirty();
                if (canSave(next) && untrack(autosave.phase) !== "failed") autosave.schedule();
              }}
              onSave={() => void saveDraft()}
              onKeepDraft={() => {
                const [snap, cur] = [readySnap(selectedPage()), untrack(draft)];
                if (!snap || !cur || !activeKey) return;
                commitDraft(activeKey, { ...cur, base: snap, conflict: false }, "dirty");
                autosave.schedule();
              }}
              onUseSavedPage={() => {
                const snap = readySnap(selectedPage());
                if (snap && activeKey) commitDraft(activeKey, draftFrom(snap), "idle");
              }}
              onNavigate={navigateWiki}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}
