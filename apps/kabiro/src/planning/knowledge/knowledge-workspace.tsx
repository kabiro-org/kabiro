import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { withoutRepeatedTitle } from "#domain/knowledge";
import { useDesktopShell, useStudioWindowChrome } from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { SaveFeedback } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../../app/ui/workspace-chrome";
import {
  createWorkspaceNavigation,
  WorkspaceNavigationToggle,
} from "../../app/ui/workspace-navigation";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/voice-input";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createDocumentSync } from "../document-draft";
import { DocumentSaveAlert } from "../document-save-alert";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
import { endSentence, removeLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
import type { KnowledgeGeneration } from "./contracts";
import {
  localizeWikiGenerationFailure,
  pageSnapshot,
  readDraft,
  type WikiDocBase,
  type WikiDocValue,
  wikiGenerationProgress,
} from "./draft";
import { KnowledgeTree, type PageMove } from "./page-tree";
import { repositoryBrowserURL, repositoryLink } from "./source-link";
import { createKnowledgeState } from "./state";
import { WikiSearch } from "./wiki-search";

const wikiValidationError = (v: WikiDocValue | undefined) =>
  !v
    ? undefined
    : !v.title.trim() && !v.body.trim()
      ? t("knowledge.wikiValidationTitleAndBodyRequired")
      : !v.title.trim()
        ? t("knowledge.wikiValidationTitleRequired")
        : !v.body.trim()
          ? t("knowledge.wikiValidationBodyRequired")
          : undefined;

const wikiSaveFeedback = (phase: string, error: string, dirty: boolean) =>
  phase === "failed" || error
    ? "error"
    : phase === "saving"
      ? "saving"
      : dirty
        ? "dirty"
        : phase === "saved"
          ? "saved"
          : "idle";

const wikiContextItem = (
  page: { id: string; title: string } | undefined,
  doc: { path: string } | undefined,
) =>
  doc
    ? {
        kind: "file" as const,
        id: doc.path,
        label: doc.path.split("/").pop() ?? doc.path,
        subtitle: doc.path,
      }
    : page
      ? {
          kind: "wiki" as const,
          id: page.id,
          label: page.title || t("common.wiki"),
          subtitle: t("common.wiki"),
        }
      : undefined;

function WikiGenerationBanner(props: {
  generation: KnowledgeGeneration | undefined;
  hasPublished: boolean;
  pending: boolean;
  onRetry: () => void;
}) {
  return (
    <Show when={isActiveGen(props.generation) || props.generation?.state === "failed"}>
      <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2 text-sm">
        <Show when={isActiveGen(props.generation) ? props.generation : undefined}>
          {(gen) => (
            <div class="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
              <span class="size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]" />
              <strong>
                {t(props.hasPublished ? "knowledge.wikiUpdating" : "knowledge.wikiGenerating")}
              </strong>
              <span class="text-ink-muted">{wikiGenerationProgress(gen())}</span>
            </div>
          )}
        </Show>
        <Show when={props.generation?.state === "failed"}>
          <p class="m-0 text-danger" role="alert">
            {t(
              props.hasPublished
                ? "knowledge.wikiUpdateFailedRetained"
                : "knowledge.wikiCreationFailed",
            )}
            {props.generation?.failure
              ? ` — ${localizeWikiGenerationFailure(props.generation.failure)}`
              : ""}
          </p>
          <Button
            variant="quiet"
            size="md"
            disabled={props.pending}
            onClick={() => props.onRetry()}
          >
            {t(props.hasPublished ? "knowledge.wikiRetryUpdate" : "knowledge.wikiRetryCreation")}
          </Button>
        </Show>
      </div>
    </Show>
  );
}

const isActiveGen = (g: KnowledgeGeneration | undefined) =>
  g?.state === "pending" || g?.state === "running";
const PAGE_MENU_ITEM =
  "flex w-full items-center gap-2 rounded-menu-item px-2 py-1.5 text-left text-sm hover:bg-chrome-hover [&>svg]:size-4! [&>svg]:flex-none";

export function KnowledgeWorkspace(props: { projectID: string }) {
  const {
    bootstrap,
    board,
    permissions,
    pending,
    mutate,
    setError,
    routePageID,
    studio,
    nav,
    commands: { space },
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
  const hasPublished = () => pages().some((p) => p.state === "active");
  const isEditable = () => Boolean(!openDocument() && selectedPage());
  const repositoryURL = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", bootstrap.forgeOrigins) ??
    "";
  const documentKey = () =>
    `${userID}:${props.projectID}:${openDocument() ? `document:${openDocument()?.path}` : `page:${selectedPage()?.id ?? "none"}`}`;

  createChangeEffect(
    () => [selectedPage(), openDocument()] as const,
    ([page, doc]) => studio.setActiveContextItem(wikiContextItem(page, doc)),
  );
  onCleanup(() => {
    const cur = untrack(studio.activeContextItem);
    if (cur?.kind === "wiki" || cur?.kind === "file") studio.setActiveContextItem(undefined);
  });

  const [searchOpen, setSearchOpen] = createSignal(false);
  const [linkNotice, setLinkNotice] = createSignal("");
  const [pageMenuOpen, setPageMenuOpen] = scopedSignal(documentKey, () => false);
  const [sourcesOpen, setSourcesOpen] = scopedSignal(
    () => (canDevelop() ? documentKey() : ""),
    () => false,
  );
  let navRoot: HTMLDivElement | undefined;
  let sidebar: HTMLElement | undefined;
  let documentRoot: HTMLDivElement | undefined;
  let bodyEditor: DocumentEditorHandle | undefined;
  let voiceHandle: VoiceInputHandle | undefined;

  const sourcesQuery = createAsyncRead<Array<{ path: string; commitSha: string }>, string>({
    scope: () => (sourcesOpen() && canDevelop() && selectedPage() ? selectedPage()?.id : undefined),
    fetch: async (pageID) => (await rpc.getKnowledgeSources(pageID)).citations,
    fallbackError: t("knowledge.wikiSourcesLoadFailed"),
  });

  const sync = createDocumentSync<WikiDocValue, WikiDocBase>({
    delayMs: 750,
    key: documentKey,
    source: () => {
      const p = !openDocument() ? selectedPage() : undefined;
      return p ? pageSnapshot(p) : undefined;
    },
    isEqual: (a, b) => a.title === b.title && a.body === b.body,
    isNewerBase: (next, cur) => next.id === cur.id && next.version > cur.version,
    sameBase: (a, b) => a.id === b.id && a.version === b.version,
    canAutoSave: () => !openDocument(),
    validate: wikiValidationError,
    loadRetained: (key) => knowledge.drafts.get(key) ?? readDraft(key),
    saveRetained: (key, snap) => {
      if (snap) {
        knowledge.drafts.set(key, snap);
        writeLocalDraft(`wiki-draft:${key}`, snap, () => {
          if (untrack(documentKey) === key) sync.setError(t("knowledge.wikiStorageUnavailable"));
        });
      } else {
        knowledge.drafts.delete(key);
        removeLocalDraft(`wiki-draft:${key}`);
      }
    },
    matchesInFlight: (incoming, sent) =>
      incoming.base.id === sent.base.id &&
      incoming.base.version === sent.base.version + 1 &&
      incoming.value.title === sent.value.title &&
      incoming.value.body === sent.value.body,
    save: async (_key, val, base) => {
      try {
        const saved = await knowledge.save(base.id, base.version, val.title, val.body);
        return { ok: true, base: { id: saved.id, version: saved.version } };
      } catch (cause) {
        const cur = selectedPage();
        const conflict = Boolean(cur && cur.id === base.id && cur.version > base.version);
        return {
          ok: false,
          conflict,
          error:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("knowledge.wikiSaveFailed"),
        };
      }
    },
  });

  createChangeEffect(documentKey, () => setLinkNotice(""), { defer: true });

  const navigation = createWorkspaceNavigation({
    root: () => navRoot,
    panel: () => sidebar,
    breakpoint: 760,
  });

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
    if (!pages().some((e) => e.id === input.pageId) || !props.projectID)
      throw new Error(t("desktop.wikiPageNotFound"));
    await rpc.movePlanningKnowledgePage({ ...input, projectId: props.projectID });
    await Promise.all([knowledge.outlineQuery.reload(), knowledge.pageQuery.reload()]);
  };
  const editField = (field: "title" | "body", value: string) => {
    const cur = untrack(sync.value);
    if (cur) sync.edit({ ...cur, [field]: value });
  };
  const navigateWiki = (href: string) => {
    const slug = /^#wiki\/([a-z0-9-]+)$/.exec(href)?.[1];
    if (!slug) return false;
    const page = pages().find((p) => p.slug === slug && p.state === "active");
    if (page) {
      setLinkNotice("");
      selectPage(page.id);
    } else setLinkNotice(t("knowledge.wikiPageUnavailable"));
    return true;
  };

  const draftTitle = () => sync.value()?.title ?? selectedPage()?.title ?? "";
  const draftBody = () => sync.value()?.body ?? "";
  const activeTitle = () => openDocument()?.title ?? draftTitle();
  const gitHref = () => {
    const doc = openDocument();
    return doc ? repositoryLink(repositoryURL(), doc.commitSha, doc.path) : undefined;
  };
  const saveFeedbackState = () => wikiSaveFeedback(sync.phase(), sync.error(), sync.dirty());
  const validationHint = () => (openDocument() ? "" : (wikiValidationError(sync.value()) ?? ""));

  return (
    <div
      ref={navRoot}
      class="wiki-workspace-container workspace-navigation-container relative col-span-full flex h-full min-h-0 min-w-0 flex-col @max-[760px]/workspace:[&_.workspace-navigation-trigger]:inline-flex"
    >
      <WindowChromeBar
        draggable={windowChrome()?.draggable}
        onDragStart={windowChrome()?.onDragStart}
        onContextMenu={windowChrome()?.onContextMenu}
        start={
          <>
            <span class="hidden max-[760px]:inline-flex">
              <WorkspaceNavigationToggle
                navigation={navigation}
                label={t("knowledge.wikiBrowsePages")}
                title={t("knowledge.wikiPages")}
              />
            </span>
            <IconBox
              name="knowledge"
              class="desktop-pane-icon size-4 text-ink-muted [&_svg]:size-[15px]"
            />
            <strong class="desktop-pane-title flex-none text-sm font-semibold text-ink">
              {t("common.wiki")}
            </strong>
            <Show when={activeTitle().trim()}>
              {(title) => (
                <>
                  <span class="flex-none text-xs text-ink-faint/60 select-none" aria-hidden="true">
                    /
                  </span>
                  <span class="min-w-0 truncate text-xs font-medium text-ink-muted" title={title()}>
                    {title()}
                  </span>
                </>
              )}
            </Show>
            <Show when={isEditable()}>
              <SaveFeedback state={saveFeedbackState()} />
            </Show>
          </>
        }
        actions={
          <div
            class="flex min-w-0 items-center gap-1"
            role="toolbar"
            aria-label={t("knowledge.wikiActions")}
          >
            <Show when={isEditable()}>
              <span class="inline-flex items-center not-has-[.voice-input-control]:hidden">
                <VoiceInputButton
                  compact
                  onHandle={(h) => {
                    voiceHandle = h;
                  }}
                  onTranscript={(text) => bodyEditor?.insertText(text)}
                />
              </span>
            </Show>
            <Show when={gitHref()}>
              {(href) => (
                <a
                  class="workspace-action inline-flex h-7 items-center rounded-pill px-2.5 text-xs font-medium text-ink-muted no-underline transition-colors hover:bg-row-hover hover:text-ink"
                  href={href()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("knowledge.wikiViewInGit")}
                </a>
              )}
            </Show>
            <Show when={openDocument() && canDevelop()}>
              <Button variant="primary" size="xs" onClick={() => void space.openPersonalIDE(false)}>
                {t("knowledge.wikiOpenProjectIde")}
              </Button>
            </Show>
            <Show when={isEditable()}>
              <div class="knowledge-page-actions relative">
                <Menu open={pageMenuOpen()} onOpenChange={setPageMenuOpen}>
                  <MenuTrigger
                    class="workspace-action workspace-menu-trigger inline-grid size-7 min-h-7 min-w-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                    aria-label={t("knowledge.wikiPageOptions")}
                    title={t("knowledge.wikiPageOptions")}
                  >
                    <Icon name="more" />
                  </MenuTrigger>
                  <MenuContent
                    class="knowledge-page-menu glass-document-popover min-w-48 rounded-menu p-[var(--menu-padding)]"
                    align="end"
                    aria-label={t("knowledge.wikiPageOptions")}
                  >
                    <MenuItem
                      value="generate"
                      class={PAGE_MENU_ITEM}
                      disabled={pending() || isActiveGen(generation())}
                      title={t("knowledge.wikiUpdateTooltip")}
                      onSelect={triggerGenerate}
                    >
                      <MenuItemIcon>
                        <Icon name="refresh" />
                      </MenuItemIcon>
                      {t("knowledge.wikiUpdateProject")}
                    </MenuItem>
                    <Show when={canDevelop()}>
                      <MenuItem
                        value="sources"
                        class={PAGE_MENU_ITEM}
                        closeOnSelect={false}
                        disabled={sourcesQuery.loading()}
                        onSelect={() => {
                          if (!selectedPage() || !canDevelop()) return;
                          if (!sourcesOpen()) setSourcesOpen(true);
                          else void sourcesQuery.reload();
                        }}
                      >
                        <MenuItemIcon>
                          <Icon name="link" />
                        </MenuItemIcon>
                        {t(
                          sourcesQuery.loading()
                            ? "knowledge.wikiLoadingSources"
                            : "common.chatSources",
                        )}
                      </MenuItem>
                      <Show when={sourcesQuery.data() || sourcesQuery.error()}>
                        <fieldset
                          class="knowledge-menu-sources m-0 grid max-h-64 min-w-0 gap-2 overflow-auto border-0 p-2 text-xs"
                          aria-label={t("common.chatSources")}
                        >
                          <Show when={sourcesQuery.data()}>
                            {(items) => (
                              <>
                                <For each={items()} keyed={(c) => `${c.commitSha}:${c.path}`}>
                                  {(c) => (
                                    <a
                                      class="text-river-deep underline-offset-[0.16em] [overflow-wrap:anywhere]"
                                      href={repositoryLink(
                                        repositoryURL(),
                                        c().commitSha,
                                        c().path,
                                      )}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      {c().path}
                                    </a>
                                  )}
                                </For>
                                <Show when={items().length === 0}>
                                  <small>{t("knowledge.wikiNoLinkedSources")}</small>
                                </Show>
                              </>
                            )}
                          </Show>
                          <Show when={sourcesQuery.error()}>
                            <p role="alert">{sourcesQuery.error()}</p>
                          </Show>
                        </fieldset>
                      </Show>
                    </Show>
                    <MenuItem
                      value="archive"
                      class={PAGE_MENU_ITEM}
                      disabled={pending() || sync.dirty()}
                      title={sync.dirty() ? t("knowledge.wikiSaveBeforeArchive") : undefined}
                      onSelect={() => void triggerArchive()}
                    >
                      <MenuItemIcon>
                        <Icon name="trash" />
                      </MenuItemIcon>
                      {t("knowledge.wikiArchivePage")}
                    </MenuItem>
                  </MenuContent>
                </Menu>
              </div>
            </Show>
          </div>
        }
        windowControls={
          <Show when={windowChrome()}>
            {(c) => (
              <WindowControlCluster
                hasActions={Boolean(isEditable() || gitHref() || (openDocument() && canDevelop()))}
                onSwap={c().onSwap}
                onClose={c().onClose}
                closeLabel={c().closeLabel}
              />
            )}
          </Show>
        }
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
          <WikiGenerationBanner
            generation={generation()}
            hasPublished={hasPublished()}
            pending={Boolean(pending())}
            onRetry={triggerGenerate}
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
            <div ref={documentRoot} class="knowledge-document pt-4! pb-32!">
              <header class="knowledge-heading workspace-heading mb-3">
                <div
                  class="knowledge-title-row workspace-heading-title flex min-w-0 flex-1 items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-6! [&>svg]:flex-none"
                  data-long={activeTitle().length > 20 ? "true" : undefined}
                >
                  <Icon name={openDocument() ? "code" : (selectedPage()?.icon ?? "knowledge")} />
                  <DocumentTitle
                    class={isEditable() ? "flex-1" : undefined}
                    label={isEditable() ? t("knowledge.wikiPageTitle") : activeTitle()}
                    value={activeTitle()}
                    editable={isEditable()}
                    onChange={(value) => editField("title", value)}
                    onEnter={() =>
                      (
                        bodyEditor?.element ??
                        documentRoot?.querySelector<HTMLElement>(
                          ".markdown-editor .ProseMirror, .markdown-editor textarea",
                        )
                      )?.focus()
                    }
                  />
                </div>
                <Show when={!openDocument() && validationHint()}>
                  <span
                    class="knowledge-validation-hint mt-1 block text-sm leading-[1.35] text-ink-muted"
                    role="status"
                    aria-live="polite"
                  >
                    {validationHint()}
                  </span>
                </Show>
              </header>
              <Show when={sync.phase() === "failed" || sync.error()}>
                <DocumentSaveAlert
                  kind="error"
                  class="knowledge-save-error mb-2 flex flex-wrap items-center gap-2 text-sm text-danger"
                  message={endSentence(sync.error() || t("knowledge.wikiSaveFailed"))}
                  saving={sync.saving()}
                  retryLabel={t("common.retry")}
                  onRetry={() => void sync.flush()}
                />
              </Show>
              <Show when={sync.conflict()}>
                <section
                  class="knowledge-compare mb-2 rounded-sm border border-line-subtle p-3 text-sm"
                  aria-label={t("knowledge.wikiCompareChanges")}
                >
                  <DocumentSaveAlert
                    kind="conflict"
                    class="grid gap-3 text-sm"
                    message={t("knowledge.wikiConflictNotice")}
                    keepLabel={t("knowledge.wikiKeepDraft")}
                    discardLabel={t("knowledge.wikiUseSavedPage")}
                    onKeep={sync.keepMine}
                    onDiscard={sync.useServer}
                  >
                    <div class="grid grid-cols-2 gap-3 @max-[601px]/workspace:grid-cols-1">
                      <article>
                        <h3 class="m-0 mb-1.5 text-sm font-semibold">
                          {t("knowledge.wikiYourDraft")}
                        </h3>
                        <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">
                          {draftBody()}
                        </pre>
                      </article>
                      <article>
                        <h3 class="m-0 mb-1.5 text-sm font-semibold">
                          {t("knowledge.wikiSavedPage")}
                        </h3>
                        <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">
                          {withoutRepeatedTitle(
                            selectedPage()?.body ?? "",
                            selectedPage()?.title ?? "",
                          )}
                        </pre>
                      </article>
                    </div>
                  </DocumentSaveAlert>
                </section>
              </Show>
              <Show
                when={isEditable()}
                fallback={
                  <MarkdownReader
                    class="knowledge-article markdown-body w-full p-0 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0"
                    label={t("knowledge.wikiRepositoryDocument")}
                    scopeKey={`${props.projectID}:${openDocument()?.path ?? selectedPage()?.id}`}
                    value={
                      openDocument()
                        ? withoutRepeatedTitle(
                            openDocument()?.body ?? "",
                            openDocument()?.title ?? "",
                          )
                        : draftBody()
                    }
                  />
                }
              >
                <DocumentEditor
                  editable={true}
                  field="knowledge"
                  attachmentScopeKey={`wiki:${selectedPage()?.id}`}
                  surfaceClass="knowledge-article min-h-48"
                  formattingAriaLabel={t("tickets.editorWikiFormattingAria")}
                  slashMenuAriaLabel={t("tickets.editorWikiBlocksAria")}
                  onHandle={(h) => {
                    bodyEditor = h;
                  }}
                  onTriggerVoice={() => voiceHandle?.toggle()}
                  onNavigate={navigateWiki}
                  value={draftBody()}
                  onChange={(value) => editField("body", value)}
                />
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
