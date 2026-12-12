import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { type knowledgeIcons, withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { SaveFeedback } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/client";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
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
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="quiet" size="sm" onClick={props.onKeepDraft}>
          {t("knowledge.wikiKeepDraft")}
        </Button>
        <Button variant="quiet" size="sm" onClick={props.onUseSavedPage}>
          {t("knowledge.wikiUseSavedPage")}
        </Button>
      </div>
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
  draft?: KnowledgeDraft | undefined;
  dirty: boolean;
  validationHint?: string | undefined;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
  leading: JSX.Element;
  onPageMenuRef(element: HTMLDivElement): void;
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
  let bodyEditor: DocumentEditorHandle | undefined;
  let headerVoiceHandle: VoiceInputHandle | undefined;

  const draftTitle = () => props.draft?.title ?? props.selectedPage?.title ?? "";
  const draftBody = () => props.draft?.body ?? "";
  const isEditableWikiPage = () => Boolean(!props.openDocument && props.selectedPage);

  createChangeEffect(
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
  createChangeEffect(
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
          <Show when={!props.openDocument && props.selectedPage} fallback={<Icon name="code" />}>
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
            when={isEditableWikiPage()}
            fallback={
              <DocumentTitle
                label={props.openDocument?.title ?? draftTitle()}
                value={props.openDocument?.title ?? draftTitle()}
                editable={false}
              />
            }
          >
            <DocumentTitle
              class="flex-1"
              label={t("knowledge.wikiPageTitle")}
              value={draftTitle()}
              editable={true}
              onChange={(value) => props.onChangeDraft("title", value)}
              onEnter={() => {
                const target =
                  bodyEditor?.element ??
                  documentRoot?.querySelector<HTMLElement>(
                    ".markdown-editor .ProseMirror, .markdown-editor textarea",
                  );
                target?.focus();
              }}
            />
          </Show>
        </div>
        <WorkspaceActionBar label={t("knowledge.wikiActions")} leading={props.leading}>
          <Show when={isEditableWikiPage()}>
            <span class="inline-flex items-center not-has-[.voice-input-control]:hidden">
              <VoiceInputButton
                compact
                onHandle={(handle) => {
                  headerVoiceHandle = handle;
                }}
                onTranscript={(transcript) => {
                  bodyEditor?.insertText(transcript);
                }}
              />
            </span>
          </Show>
          <Show when={props.draft?.conflict}>
            <Button
              variant="ghost"
              size="sm"
              class="workspace-action"
              onClick={() => setCompareOpen((open) => !open)}
            >
              {t("knowledge.wikiCompareChanges")}
            </Button>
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
            <Button variant="primary" size="sm" onClick={props.onOpenIDE}>
              {t("knowledge.wikiOpenProjectIde")}
            </Button>
          </Show>
          <div
            class="knowledge-page-actions relative"
            ref={(element) => {
              props.onPageMenuRef(element);
            }}
          >
            <Show when={isEditableWikiPage()}>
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
            <Show
              when={!props.validationHint}
              fallback={
                <span
                  class="knowledge-validation-hint text-sm leading-[1.35] text-ink-muted"
                  role="status"
                  aria-live="polite"
                >
                  {props.validationHint}
                </span>
              }
            >
              <SaveFeedback
                state={resolveSaveFeedbackState(props.saveState, props.saveError, props.dirty)}
              />
            </Show>
          </div>
        </Show>
      </header>
      <Show when={props.saveState === "failed" || props.saveError}>
        <div
          class="knowledge-save-error mb-2 flex items-center gap-2 text-sm text-danger"
          role="alert"
        >
          <span>{sentence(props.saveError || t("knowledge.wikiSaveFailed"))}</span>
          <Button
            variant="quiet"
            size="sm"
            disabled={props.saveState === "saving"}
            onClick={props.onSave}
          >
            {t("common.retry")}
          </Button>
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
        when={isEditableWikiPage()}
        fallback={
          <MarkdownReader
            class="knowledge-article markdown-body w-full p-0 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0"
            label={t("knowledge.wikiRepositoryDocument")}
            scopeKey={`${props.projectID}:${props.openDocument?.path ?? props.selectedPage?.id}`}
            value={
              props.openDocument
                ? withoutRepeatedTitle(props.openDocument.body, props.openDocument.title)
                : draftBody()
            }
          />
        }
      >
        <DocumentEditor
          editable={true}
          field="knowledge"
          attachmentScopeKey={`wiki:${props.selectedPage?.id}`}
          surfaceClass="knowledge-article min-h-48"
          formattingAriaLabel={t("tickets.editorWikiFormattingAria")}
          slashMenuAriaLabel={t("tickets.editorWikiBlocksAria")}
          onHandle={(handle) => {
            bodyEditor = handle;
          }}
          onTriggerVoice={() => {
            headerVoiceHandle?.toggle();
          }}
          onNavigate={props.onNavigate}
          value={draftBody()}
          onChange={(value) => props.onChangeDraft("body", value)}
          toolbarExtraActions={
            props.onCreateTicketFromSelection
              ? ({ selectedText, dismiss }) => (
                  <>
                    <span
                      class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
                      aria-hidden="true"
                    />
                    <Button
                      variant="ghost"
                      size="xs"
                      class="h-[var(--editor-format-control-height)] min-h-0 px-2 text-xs font-semibold text-ink"
                      aria-label={t("tickets.editorCreateTicketAria")}
                      data-tip={t("tickets.editorCreateTicketTip")}
                      data-tip-speed="quick"
                      onClick={() => {
                        dismiss();
                        if (selectedText) {
                          props.onCreateTicketFromSelection?.(
                            selectedText,
                            props.selectedPage?.title,
                          );
                        }
                      }}
                    >
                      {t("tickets.editorCreateTicketButton")}
                    </Button>
                  </>
                )
              : undefined
          }
        />
      </Show>
    </div>
  );
}
