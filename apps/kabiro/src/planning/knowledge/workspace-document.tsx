import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { withoutRepeatedTitle } from "#domain/knowledge/document-merge";
import type { knowledgeIcons } from "#domain/knowledge/page-tree";
import { MarkdownEditor } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { SaveFeedback } from "../../app/ui/feedback";
import { Textarea } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import type {
  KnowledgeGeneration,
  KnowledgePage,
  KnowledgePageOutline,
  OpenRepositoryDocument,
} from "./contracts";
import type { KnowledgeDraft } from "./draft";
import { PageOrganization } from "./page-organization";
import type { PageMove } from "./page-tree";
import { repositoryLink } from "./source-link";

const PAGE_MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 rounded-menu-item px-2 py-1.5 text-left text-sm hover:bg-chrome-hover [&>svg]:size-4! [&>svg]:flex-none";

function sentence(text: string) {
  const value = text.trim();
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function resolveSaveFeedbackState(
  saveState: "idle" | "saving" | "saved" | "failed",
  saveError: string,
  dirty: boolean,
): "error" | "saving" | "dirty" | "saved" | "idle" {
  if (saveState === "failed" || saveError) return "error";
  if (saveState === "saving") return "saving";
  if (dirty) return "dirty";
  if (saveState === "saved") return "saved";
  return "idle";
}

function PageSourcesSection(props: {
  canDevelop: boolean;
  loading: boolean;
  sources: Array<{ path: string; commitSha: string }> | undefined;
  error: string;
  repositoryURL: string;
  onLoadSources(): void;
}) {
  return (
    <Show when={props.canDevelop}>
      <MenuItem
        value="sources"
        class={PAGE_MENU_ITEM_CLASS}
        closeOnSelect={false}
        disabled={props.loading}
        onSelect={props.onLoadSources}
      >
        <MenuItemIcon>
          <Icon name="link" />
        </MenuItemIcon>
        {props.loading ? t("knowledge.wikiLoadingSources") : t("knowledge.wikiSources")}
      </MenuItem>
      <Show when={props.sources}>
        {(items) => (
          <fieldset
            class="knowledge-menu-sources m-0 grid max-h-64 min-w-0 gap-2 overflow-auto border-0 p-2 text-xs"
            aria-label={t("knowledge.wikiSources")}
          >
            <For each={items()}>
              {(citation) => (
                <a
                  class="text-river-deep underline-offset-[0.16em] [overflow-wrap:anywhere] pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                  href={repositoryLink(props.repositoryURL, citation.commitSha, citation.path)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {citation.path}
                </a>
              )}
            </For>
            <Show when={items().length === 0}>
              <small>{t("knowledge.wikiNoLinkedSources")}</small>
            </Show>
          </fieldset>
        )}
      </Show>
      <Show when={props.error}>
        <fieldset
          class="knowledge-menu-sources m-0 grid max-h-64 min-w-0 gap-2 overflow-auto border-0 p-2 text-xs"
          aria-label={t("knowledge.wikiSources")}
        >
          <p role="alert">{props.error}</p>
        </fieldset>
      </Show>
    </Show>
  );
}

function ConflictCompareSection(props: {
  draftBody: string;
  selectedPage?: KnowledgePage | undefined;
  onKeepDraft(): void;
  onUseSavedPage(): void;
}) {
  return (
    <section
      class="knowledge-compare mb-2 rounded-sm border border-line-subtle p-3 text-sm"
      aria-label={t("knowledge.wikiCompareChanges")}
    >
      <p class="m-0 mb-3">{t("knowledge.wikiConflictNotice")}</p>
      <div class="grid grid-cols-2 gap-3 @max-[601px]/workspace:grid-cols-1">
        <article>
          <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiYourDraft")}</h3>
          <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">{props.draftBody}</pre>
        </article>
        <article>
          <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiSavedPage")}</h3>
          <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">
            {withoutRepeatedTitle(
              props.selectedPage?.currentRevision?.body ?? "",
              props.selectedPage?.title ?? "",
            )}
          </pre>
        </article>
      </div>
      <button type="button" class="quiet-button" onClick={props.onKeepDraft}>
        {t("knowledge.wikiKeepDraft")}
      </button>
      <button type="button" class="quiet-button" onClick={props.onUseSavedPage}>
        {t("knowledge.wikiUseSavedPage")}
      </button>
    </section>
  );
}

export function WorkspaceDocument(props: {
  documentKey: string;
  hidden: boolean;
  projectID: string;
  pages: KnowledgePageOutline[];
  selectedPage?: KnowledgePage | undefined;
  openDocument?: OpenRepositoryDocument | undefined;
  generation?: KnowledgeGeneration | undefined;
  pending: boolean;
  canDevelop: boolean;
  repositoryURL: string;
  editing: boolean;
  draft?: KnowledgeDraft | undefined;
  dirty: boolean;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
  leading: JSX.Element;
  onPageMenuRef(element: HTMLDivElement): void;
  onBeginEdit(): void;
  onStopEdit(): void;
  onChangeDraft(field: "title" | "body", value: string): void;
  onSave(): void;
  onKeepDraft(): void;
  onUseSavedPage(): void;
  onOpenHistory(): void;
  onGenerate(): void;
  onSources(pageID: string): Promise<Array<{ path: string; commitSha: string }>>;
  onArchive(): void;
  onMove(move: PageMove): Promise<void>;
  onIcon(icon: (typeof knowledgeIcons)[number]): Promise<void>;
  onOpenIDE(): void;
  onNavigate(href: string): boolean;
  onCreateTicketFromSelection?: ((selectedText: string, pageTitle?: string) => void) | undefined;
}) {
  const [compareOpen, setCompareOpen] = createSignal(false);
  const [pageMenuOpen, setPageMenuOpen] = createSignal(false);
  const [sources, setSources] = createSignal<Array<{ path: string; commitSha: string }>>();
  const [sourcesError, setSourcesError] = createSignal("");
  const [sourcesLoading, setSourcesLoading] = createSignal(false);
  let sourceRequest = 0;
  let documentRoot: HTMLDivElement | undefined;

  const draftTitle = () => props.draft?.title ?? props.selectedPage?.title ?? "";
  const draftBody = () => props.draft?.body ?? "";

  createEffect(
    () => props.documentKey,
    () => {
      setCompareOpen(false);
      setPageMenuOpen(false);
      sourceRequest += 1;
      setSources(undefined);
      setSourcesError("");
      setSourcesLoading(false);
    },
  );
  createEffect(
    () => props.canDevelop,
    (develop) => {
      if (develop) return;
      sourceRequest += 1;
      setSources(undefined);
      setSourcesError("");
      setSourcesLoading(false);
    },
  );

  async function loadSources() {
    if (sourcesLoading()) return;
    const page = props.selectedPage;
    if (!page) return;
    const request = ++sourceRequest;
    setSourcesLoading(true);
    setSourcesError("");
    try {
      const value = await props.onSources(page.id);
      if (request === sourceRequest && props.canDevelop) setSources(value);
    } catch {
      if (request === sourceRequest) setSourcesError(t("knowledge.wikiSourcesLoadFailed"));
    } finally {
      if (request === sourceRequest) setSourcesLoading(false);
    }
  }

  return (
    <div ref={documentRoot} class="knowledge-document pt-4! pb-6!" hidden={props.hidden}>
      <header class="knowledge-heading workspace-heading mb-3">
        <div
          class="knowledge-title-row workspace-heading-title flex min-w-0 items-start gap-2 max-[761px]:data-[long=true]:basis-full [&>svg]:mt-0.5 [&>svg]:size-6! [&>svg]:flex-none"
          data-long={(props.openDocument?.title ?? draftTitle()).length > 20 ? "true" : undefined}
        >
          <Show when={!props.openDocument && props.selectedPage} fallback={<Icon name="ticket" />}>
            {(page) => (
              <PageOrganization
                page={page()}
                pages={props.pages}
                onMove={props.onMove}
                onIcon={props.onIcon}
              />
            )}
          </Show>
          <Show
            when={props.editing && !props.openDocument}
            fallback={
              <h2
                class="m-0 min-w-0 flex-1 p-0 font-display text-2xl leading-[1.15] font-normal tracking-[var(--tracking-tight)] italic [overflow-wrap:anywhere]"
                aria-label={props.openDocument?.title ?? draftTitle()}
              >
                <Show when={!props.openDocument} fallback={props.openDocument?.title}>
                  <button
                    type="button"
                    class="knowledge-title-button block min-h-0 w-full rounded-xs bg-transparent p-0 text-left [font:inherit] tracking-[inherit] whitespace-normal [overflow-wrap:anywhere] hover:bg-transparent"
                    aria-label={t("knowledge.wikiEditTitleAria", { title: draftTitle() })}
                    title={t("knowledge.wikiEditTitle")}
                    onClick={props.onBeginEdit}
                  >
                    {draftTitle()}
                  </button>
                </Show>
              </h2>
            }
          >
            <Textarea
              class="m-0 min-h-0 w-full min-w-0 flex-1 resize-none rounded-xs border-0 bg-transparent p-0 font-display text-2xl leading-[1.15] font-normal tracking-[var(--tracking-tight)] text-ink italic shadow-none [field-sizing:content] [overflow-wrap:anywhere]"
              aria-label={t("knowledge.wikiPageTitle")}
              rows={1}
              maxlength={200}
              value={draftTitle()}
              onValueChange={(value) => props.onChangeDraft("title", value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
            />
          </Show>
        </div>
        <WorkspaceActionBar label={t("knowledge.wikiActions")} leading={props.leading}>
          <Show when={props.editing && !props.openDocument}>
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              onClick={props.onStopEdit}
            >
              {t("knowledge.wikiDoneEditing")}
            </button>
          </Show>
          <Show when={props.draft?.conflict}>
            <button
              type="button"
              class="workspace-action"
              onClick={() => setCompareOpen((open) => !open)}
            >
              {t("knowledge.wikiCompareChanges")}
            </button>
          </Show>
          <Show
            when={
              props.openDocument &&
              repositoryLink(
                props.repositoryURL,
                props.openDocument.commitSha,
                props.openDocument.path,
              )
            }
          >
            {(href) => (
              <a class="workspace-action" href={href()} target="_blank" rel="noopener noreferrer">
                {t("knowledge.wikiViewInGit")}
              </a>
            )}
          </Show>
          <Show when={props.openDocument && props.canDevelop}>
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              onClick={props.onOpenIDE}
            >
              {t("knowledge.wikiOpenProjectIde")}
            </button>
          </Show>
          <div
            class="knowledge-page-actions relative"
            ref={(element) => {
              props.onPageMenuRef(element);
            }}
          >
            <Show when={props.selectedPage && !props.openDocument}>
              <Menu open={pageMenuOpen()} onOpenChange={setPageMenuOpen}>
                <MenuTrigger
                  class="workspace-action workspace-menu-trigger"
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
                  <Show when={!props.editing}>
                    <MenuItem
                      value="edit"
                      class={PAGE_MENU_ITEM_CLASS}
                      onSelect={() => {
                        props.onBeginEdit();
                        requestAnimationFrame(() =>
                          documentRoot
                            ?.querySelector<HTMLTextAreaElement>(".knowledge-title-row textarea")
                            ?.focus({ preventScroll: true }),
                        );
                      }}
                    >
                      <MenuItemIcon>
                        <Icon name="file" />
                      </MenuItemIcon>
                      {t("knowledge.wikiEditPage")}
                    </MenuItem>
                  </Show>
                  <MenuItem
                    value="history"
                    class={PAGE_MENU_ITEM_CLASS}
                    onSelect={props.onOpenHistory}
                  >
                    <MenuItemIcon>
                      <Icon name="history" />
                    </MenuItemIcon>
                    {t("knowledge.wikiHistory")}
                  </MenuItem>
                  <MenuItem
                    value="generate"
                    class={PAGE_MENU_ITEM_CLASS}
                    disabled={
                      props.pending ||
                      ["pending", "running"].includes(props.generation?.state ?? "")
                    }
                    title={t("knowledge.wikiUpdateTooltip")}
                    onSelect={props.onGenerate}
                  >
                    <MenuItemIcon>
                      <Icon name="refresh" />
                    </MenuItemIcon>
                    {t("knowledge.wikiUpdateProject")}
                  </MenuItem>
                  <Show when={props.editing}>
                    <MenuItem value="read" class={PAGE_MENU_ITEM_CLASS} onSelect={props.onStopEdit}>
                      <MenuItemIcon>
                        <Icon name="knowledge" />
                      </MenuItemIcon>
                      {t("knowledge.wikiReadPage")}
                    </MenuItem>
                  </Show>
                  <PageSourcesSection
                    canDevelop={props.canDevelop}
                    loading={sourcesLoading()}
                    sources={sources()}
                    error={sourcesError()}
                    repositoryURL={props.repositoryURL}
                    onLoadSources={() => void loadSources()}
                  />
                  <MenuItem
                    value="archive"
                    class={PAGE_MENU_ITEM_CLASS}
                    disabled={props.pending || props.dirty}
                    onSelect={props.onArchive}
                  >
                    <MenuItemIcon>
                      <Icon name="trash" />
                    </MenuItemIcon>
                    {t("knowledge.wikiArchivePage")}
                  </MenuItem>
                </MenuContent>
              </Menu>
            </Show>
          </div>
        </WorkspaceActionBar>
        <Show when={!props.openDocument}>
          <div class="workspace-heading-meta knowledge-heading-meta mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <Show when={props.editing}>
              <span class="knowledge-editing-badge inline-flex items-center rounded-pill border border-line-accent bg-accent px-2 py-0.5 text-xs leading-[var(--leading-label)] font-medium text-river-deep">
                {t("knowledge.wikiEditing")}
              </span>
            </Show>
            <SaveFeedback
              state={resolveSaveFeedbackState(props.saveState, props.saveError, props.dirty)}
            />
          </div>
        </Show>
      </header>
      <Show when={props.saveState === "failed" || props.saveError}>
        <div
          class="knowledge-save-error mb-2 flex items-center gap-2 text-sm text-danger"
          role="alert"
        >
          <span>{sentence(props.saveError || t("knowledge.wikiSaveFailed"))}</span>
          <button
            type="button"
            class="quiet-button"
            disabled={props.saveState === "saving"}
            onClick={props.onSave}
          >
            {t("common.retry")}
          </button>
        </div>
      </Show>
      <Show when={compareOpen() && props.draft?.conflict}>
        <ConflictCompareSection
          draftBody={draftBody()}
          selectedPage={props.selectedPage}
          onKeepDraft={() => {
            props.onKeepDraft();
            setCompareOpen(false);
          }}
          onUseSavedPage={() => {
            props.onUseSavedPage();
            setCompareOpen(false);
          }}
        />
      </Show>
      <Show
        when={props.editing}
        fallback={
          <MarkdownReader
            class="knowledge-article markdown-body w-full p-0 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0"
            label={
              props.openDocument
                ? t("knowledge.wikiRepositoryDocument")
                : t("knowledge.wikiEditBody")
            }
            scopeKey={`${props.projectID}:${props.openDocument?.path ?? props.selectedPage?.id}`}
            onNavigate={props.openDocument ? undefined : props.onNavigate}
            wikiPages={
              props.openDocument ? undefined : props.pages.filter((page) => page.state === "active")
            }
            onEdit={props.openDocument ? undefined : props.onBeginEdit}
            value={
              props.openDocument
                ? withoutRepeatedTitle(props.openDocument.body, props.openDocument.title)
                : draftBody()
            }
          />
        }
      >
        <MarkdownEditor
          attachmentScopeKey={`wiki:${props.selectedPage?.id}`}
          value={draftBody()}
          onChange={(value) => props.onChangeDraft("body", value)}
          onCreateTicket={
            props.onCreateTicketFromSelection
              ? (selectedText) =>
                  props.onCreateTicketFromSelection?.(selectedText, props.selectedPage?.title)
              : undefined
          }
        />
      </Show>
    </div>
  );
}
