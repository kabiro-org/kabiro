import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { knowledgeIcons, pageSiblings, withoutRepeatedTitle } from "#domain/knowledge";
import { hasParentCycle } from "#domain/schema-primitives";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { SaveFeedback } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { ChoiceSelect } from "../../app/ui/select";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/client";
import { plainErrorMessage } from "../../shared/command-error";
import { DocumentSaveAlert } from "../document-save-alert";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
import { endSentence, scopedSignal } from "../local-draft";
import type { KnowledgePage, KnowledgePageOutline } from "./contracts";
import type { KnowledgeDraft } from "./draft";
import type { KnowledgeWorkspaceProps } from "./knowledge-workspace";
import type { PageMove } from "./page-tree";
import { repositoryLink } from "./source-link";

const PAGE_MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 rounded-menu-item px-2 py-1.5 text-left text-sm hover:bg-chrome-hover [&>svg]:size-4! [&>svg]:flex-none";
const ORDER_BUTTON_CLASS =
  "flex-1 rounded-sm border border-line-subtle bg-transparent px-2.5 py-1.5 text-sm text-ink transition-colors hover:bg-chrome-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const ICON_LABEL_KEYS = {
  knowledge: "knowledge.wikiIconKnowledge",
  home: "knowledge.wikiIconHome",
  ticket: "knowledge.wikiIconTicket",
  ide: "common.code",
  preview: "common.preview",
  settings: "common.settings",
} as const satisfies Record<(typeof knowledgeIcons)[number], string>;

function PageOrganization(props: {
  page: KnowledgePage;
  pages: KnowledgePageOutline[];
  onMove(move: PageMove): Promise<void>;
  onIcon(icon: (typeof knowledgeIcons)[number]): Promise<void>;
}) {
  const [error, setError] = createSignal("");
  const [pending, setPending] = createSignal(false);
  async function change(action: () => Promise<void>) {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("knowledge.wikiPageUpdateFailed"),
      );
    } finally {
      setPending(false);
    }
  }
  const siblings = () => pageSiblings(props.pages, props.page.parentId ?? null);
  const position = () => siblings().findIndex((page) => page.id === props.page.id);
  const reorder = (direction: -1 | 1) => {
    const [list, index] = [siblings(), position()];
    void change(() =>
      props.onMove({
        pageId: props.page.id,
        parentId: props.page.parentId ?? null,
        beforeId: direction === -1 ? (list[index - 1]?.id ?? null) : (list[index + 2]?.id ?? null),
      }),
    );
  };
  return (
    <div class="page-organization relative mt-0.5 flex-none">
      <Popover>
        <PopoverTrigger
          class="flex min-h-0 cursor-pointer rounded-sm border-0 bg-transparent p-1 shadow-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center [&_svg]:size-5!"
          aria-label={t("knowledge.wikiOrganizePage")}
          data-tip={t("knowledge.wikiOrganizePage")}
        >
          <Icon name={props.page.icon} />
        </PopoverTrigger>
        <PopoverContent
          class="page-organization-menu glass-document-popover w-64 rounded-menu p-[var(--popover-padding)] text-sm pointer-coarse:w-[min(20rem,calc(100vw-2.5rem))]"
          align="start"
          aria-label={t("knowledge.wikiOrganizePage")}
        >
          <fieldset
            class="page-icon-options m-0 flex gap-1 border-0 p-0 [&_svg]:size-5!"
            aria-label={t("knowledge.wikiPageIcon")}
          >
            <For each={knowledgeIcons}>
              {(icon) => (
                <button
                  type="button"
                  class="rounded-sm p-2 transition-colors hover:bg-chrome-hover aria-[pressed=true]:bg-accent aria-[pressed=true]:text-river-deep pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-label={t("knowledge.wikiUseIcon", { icon: t(ICON_LABEL_KEYS[icon]) })}
                  data-tip={t(ICON_LABEL_KEYS[icon])}
                  aria-pressed={props.page.icon === icon ? "true" : "false"}
                  disabled={pending()}
                  onClick={() => void change(() => props.onIcon(icon))}
                >
                  <Icon name={icon} />
                </button>
              )}
            </For>
          </fieldset>
          <div class="grid gap-1 p-2">
            <span class="text-sm font-medium">{t("knowledge.wikiMovePage")}</span>
            <ChoiceSelect
              class="w-full pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              aria-label={t("knowledge.wikiParentPage")}
              disabled={pending()}
              value={props.page.parentId ?? ""}
              options={[
                { value: "", label: t("knowledge.wikiRoot") },
                ...props.pages
                  .filter((page) => !hasParentCycle(props.pages, props.page.id, page.id))
                  .map((page) => ({ value: page.id, label: page.title })),
              ]}
              onChange={(value) =>
                void change(() =>
                  props.onMove({ pageId: props.page.id, parentId: value || null, beforeId: null }),
                )
              }
            />
          </div>
          <div class="page-order-actions flex gap-1.5 px-2 pb-1">
            <button
              type="button"
              class={ORDER_BUTTON_CLASS}
              disabled={pending() || position() <= 0}
              onClick={() => reorder(-1)}
            >
              {t("knowledge.wikiMoveUp")}
            </button>
            <button
              type="button"
              class={ORDER_BUTTON_CLASS}
              disabled={pending() || position() < 0 || position() >= siblings().length - 1}
              onClick={() => reorder(1)}
            >
              {t("knowledge.wikiMoveDown")}
            </button>
          </div>
          <Show when={error()}>
            <p class="m-2 text-danger" role="alert">
              {error()}
            </p>
          </Show>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function WikiChromeBar(props: {
  workspace: KnowledgeWorkspaceProps;
  windowChrome?: StudioWindowChrome | undefined;
  documentKey: string;
  draft?: KnowledgeDraft | undefined;
  dirty: boolean;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
  leading: JSX.Element;
  onToggleCompare: () => void;
  onVoiceHandle: (handle: VoiceInputHandle | undefined) => void;
  onInsertTranscript: (text: string) => void;
}) {
  const docKey = () => props.documentKey;
  const [pageMenuOpen, setPageMenuOpen] = scopedSignal(docKey, () => false);
  const [sourcesOpen, setSourcesOpen] = scopedSignal(
    () => (props.workspace.canDevelop ? props.documentKey : ""),
    () => false,
  );
  const sourcesQuery = createAsyncRead<Array<{ path: string; commitSha: string }>, string>({
    scope: () =>
      sourcesOpen() && props.workspace.canDevelop && props.workspace.selectedPage
        ? props.workspace.selectedPage.id
        : undefined,
    fetch: (pageID) => props.workspace.onSources(pageID),
    fallbackError: t("knowledge.wikiSourcesLoadFailed"),
  });
  const chrome = () => props.windowChrome;
  const isEditableWikiPage = () =>
    Boolean(!props.workspace.openDocument && props.workspace.selectedPage);
  const activeTitle = () =>
    props.workspace.openDocument?.title ??
    props.draft?.title ??
    props.workspace.selectedPage?.title ??
    "";
  const saveFeedbackState = () =>
    props.saveState === "failed" || props.saveError
      ? "error"
      : props.saveState === "saving"
        ? "saving"
        : props.dirty
          ? "dirty"
          : props.saveState === "saved"
            ? "saved"
            : "idle";
  const gitHref = () =>
    props.workspace.openDocument
      ? repositoryLink(
          props.workspace.repositoryURL,
          props.workspace.openDocument.commitSha,
          props.workspace.openDocument.path,
        )
      : undefined;
  const hasActions = () =>
    Boolean(
      isEditableWikiPage() ||
        props.draft?.conflict ||
        gitHref() ||
        (props.workspace.openDocument && props.workspace.canDevelop),
    );

  return (
    <WindowChromeBar
      draggable={chrome()?.draggable}
      onDragStart={chrome()?.onDragStart}
      onContextMenu={chrome()?.onContextMenu}
      start={
        <>
          <span class="hidden max-[760px]:inline-flex">{props.leading}</span>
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
          <Show when={isEditableWikiPage()}>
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
          <Show when={isEditableWikiPage()}>
            <span class="inline-flex items-center not-has-[.voice-input-control]:hidden">
              <VoiceInputButton
                compact
                onHandle={props.onVoiceHandle}
                onTranscript={props.onInsertTranscript}
              />
            </span>
          </Show>
          <Show when={props.draft?.conflict}>
            <Button
              variant="ghost"
              size="xs"
              class="workspace-action"
              onClick={props.onToggleCompare}
            >
              {t("knowledge.wikiCompareChanges")}
            </Button>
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
          <Show when={props.workspace.openDocument && props.workspace.canDevelop}>
            <Button variant="primary" size="xs" onClick={() => props.workspace.onOpenIDE()}>
              {t("knowledge.wikiOpenProjectIde")}
            </Button>
          </Show>
          <Show when={isEditableWikiPage()}>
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
                    class={PAGE_MENU_ITEM_CLASS}
                    disabled={
                      props.workspace.pending ||
                      ["pending", "running"].includes(props.workspace.generation?.state ?? "")
                    }
                    title={t("knowledge.wikiUpdateTooltip")}
                    onSelect={() => props.workspace.onGenerate()}
                  >
                    <MenuItemIcon>
                      <Icon name="refresh" />
                    </MenuItemIcon>
                    {t("knowledge.wikiUpdateProject")}
                  </MenuItem>
                  <Show when={props.workspace.canDevelop}>
                    <MenuItem
                      value="sources"
                      class={PAGE_MENU_ITEM_CLASS}
                      closeOnSelect={false}
                      disabled={sourcesQuery.loading()}
                      onSelect={() => {
                        if (!props.workspace.selectedPage || !props.workspace.canDevelop) return;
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
                                    class="text-river-deep underline-offset-[0.16em] [overflow-wrap:anywhere] pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                                    href={repositoryLink(
                                      props.workspace.repositoryURL,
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
                    class={PAGE_MENU_ITEM_CLASS}
                    disabled={props.workspace.pending || props.dirty}
                    title={props.dirty ? t("knowledge.wikiSaveBeforeArchive") : undefined}
                    onSelect={() => props.workspace.onArchive()}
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
        <Show when={chrome()}>
          {(c) => (
            <WindowControlCluster
              hasActions={hasActions()}
              onSwap={c().onSwap}
              onClose={c().onClose}
              closeLabel={c().closeLabel}
            />
          )}
        </Show>
      }
    />
  );
}

export function WorkspaceDocument(props: {
  workspace: KnowledgeWorkspaceProps;
  documentKey: string;
  draft?: KnowledgeDraft | undefined;
  validationHint?: string | undefined;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
  compareOpen: boolean;
  onCompareOpenChange: (open: boolean) => void;
  onBodyEditor: (handle: DocumentEditorHandle | undefined) => void;
  onTriggerVoice: () => void;
  onChangeDraft(field: "title" | "body", value: string): void;
  onSave(): void;
  onKeepDraft(): void;
  onUseSavedPage(): void;
  onNavigate(href: string): boolean;
}) {
  let documentRoot: HTMLDivElement | undefined;
  let bodyEditor: DocumentEditorHandle | undefined;

  const draftTitle = () => props.draft?.title ?? props.workspace.selectedPage?.title ?? "";
  const draftBody = () => props.draft?.body ?? "";
  const isEditableWikiPage = () =>
    Boolean(!props.workspace.openDocument && props.workspace.selectedPage);

  return (
    <div ref={documentRoot} class="knowledge-document pt-4! pb-6!">
      <header class="knowledge-heading workspace-heading mb-3">
        <div
          class="knowledge-title-row workspace-heading-title flex min-w-0 flex-1 items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-6! [&>svg]:flex-none"
          data-long={
            (props.workspace.openDocument?.title ?? draftTitle()).length > 20 ? "true" : undefined
          }
        >
          <Show
            when={!props.workspace.openDocument && props.workspace.selectedPage}
            fallback={<Icon name="code" />}
          >
            {(page) => (
              <PageOrganization
                page={page()}
                pages={props.workspace.pages}
                onMove={props.workspace.onMove}
                onIcon={props.workspace.onIcon}
              />
            )}
          </Show>
          <DocumentTitle
            class={isEditableWikiPage() ? "flex-1" : undefined}
            label={
              isEditableWikiPage()
                ? t("knowledge.wikiPageTitle")
                : (props.workspace.openDocument?.title ?? draftTitle())
            }
            value={
              isEditableWikiPage()
                ? draftTitle()
                : (props.workspace.openDocument?.title ?? draftTitle())
            }
            editable={isEditableWikiPage()}
            onChange={(value) => props.onChangeDraft("title", value)}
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
        <Show when={!props.workspace.openDocument && props.validationHint}>
          <div class="workspace-heading-meta knowledge-heading-meta mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span
              class="knowledge-validation-hint text-sm leading-[1.35] text-ink-muted"
              role="status"
              aria-live="polite"
            >
              {props.validationHint}
            </span>
          </div>
        </Show>
      </header>
      <Show when={props.saveState === "failed" || props.saveError}>
        <DocumentSaveAlert
          kind="error"
          class="knowledge-save-error mb-2 flex flex-wrap items-center gap-2 text-sm text-danger"
          message={endSentence(props.saveError || t("knowledge.wikiSaveFailed"))}
          saving={props.saveState === "saving"}
          retryLabel={t("common.retry")}
          onRetry={props.onSave}
        />
      </Show>
      <Show when={props.draft?.conflict && !props.compareOpen}>
        <div
          class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-accent bg-subpane px-3 py-2 text-xs text-ink"
          role="alert"
        >
          <span>{t("knowledge.wikiConflictNotice")}</span>
          <button
            type="button"
            class="quiet-button h-7 min-h-7 px-2.5 py-0 text-xs"
            onClick={() => props.onCompareOpenChange(true)}
          >
            {t("knowledge.wikiCompareChanges")}
          </button>
        </div>
      </Show>
      <Show when={props.compareOpen && props.draft?.conflict}>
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
            onKeep={() => {
              props.onKeepDraft();
              props.onCompareOpenChange(false);
            }}
            onDiscard={() => {
              props.onUseSavedPage();
              props.onCompareOpenChange(false);
            }}
          >
            <div class="grid grid-cols-2 gap-3 @max-[601px]/workspace:grid-cols-1">
              <article>
                <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiYourDraft")}</h3>
                <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">{draftBody()}</pre>
              </article>
              <article>
                <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiSavedPage")}</h3>
                <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">
                  {withoutRepeatedTitle(
                    props.workspace.selectedPage?.currentRevision?.body ?? "",
                    props.workspace.selectedPage?.title ?? "",
                  )}
                </pre>
              </article>
            </div>
          </DocumentSaveAlert>
        </section>
      </Show>
      <Show
        when={isEditableWikiPage()}
        fallback={
          <MarkdownReader
            class="knowledge-article markdown-body w-full p-0 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0"
            label={t("knowledge.wikiRepositoryDocument")}
            scopeKey={`${props.workspace.projectID}:${props.workspace.openDocument?.path ?? props.workspace.selectedPage?.id}`}
            value={
              props.workspace.openDocument
                ? withoutRepeatedTitle(
                    props.workspace.openDocument.body,
                    props.workspace.openDocument.title,
                  )
                : draftBody()
            }
          />
        }
      >
        <DocumentEditor
          editable={true}
          field="knowledge"
          attachmentScopeKey={`wiki:${props.workspace.selectedPage?.id}`}
          surfaceClass="knowledge-article min-h-48"
          formattingAriaLabel={t("tickets.editorWikiFormattingAria")}
          slashMenuAriaLabel={t("tickets.editorWikiBlocksAria")}
          onHandle={(h) => {
            bodyEditor = h;
            props.onBodyEditor(h);
          }}
          onTriggerVoice={props.onTriggerVoice}
          onNavigate={props.onNavigate}
          value={draftBody()}
          onChange={(value) => props.onChangeDraft("body", value)}
          toolbarExtraActions={
            props.workspace.onCreateTicketFromSelection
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
                        if (selectedText)
                          props.workspace.onCreateTicketFromSelection?.(
                            selectedText,
                            props.workspace.selectedPage?.title,
                          );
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
