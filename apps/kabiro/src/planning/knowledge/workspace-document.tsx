import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import { withoutRepeatedTitle } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { SaveFeedback } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/voice-input";
import { rpc } from "../../platform/rpc/client";
import { DocumentSaveAlert } from "../document-save-alert";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
import { endSentence, scopedSignal } from "../local-draft";
import type { KnowledgeDraft } from "./draft";
import type { KnowledgeDocumentHost } from "./knowledge-workspace";
import { repositoryLink } from "./source-link";

const PAGE_MENU_ITEM =
  "flex w-full items-center gap-2 rounded-menu-item px-2 py-1.5 text-left text-sm hover:bg-chrome-hover [&>svg]:size-4! [&>svg]:flex-none";

export function WikiChromeBar(props: {
  workspace: KnowledgeDocumentHost;
  windowChrome?: StudioWindowChrome | undefined;
  documentKey: string;
  draft?: KnowledgeDraft | undefined;
  dirty: boolean;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
  leading: JSX.Element;
  onVoiceHandle: (handle: VoiceInputHandle | undefined) => void;
  onInsertTranscript: (text: string) => void;
}) {
  const [pageMenuOpen, setPageMenuOpen] = scopedSignal(
    () => props.documentKey,
    () => false,
  );
  const [sourcesOpen, setSourcesOpen] = scopedSignal(
    () => (props.workspace.canDevelop ? props.documentKey : ""),
    () => false,
  );
  const sourcesQuery = createAsyncRead<Array<{ path: string; commitSha: string }>, string>({
    scope: () =>
      sourcesOpen() && props.workspace.canDevelop && props.workspace.selectedPage
        ? props.workspace.selectedPage.id
        : undefined,
    fetch: async (pageID) => (await rpc.getKnowledgeSources(pageID)).citations,
    fallbackError: t("knowledge.wikiSourcesLoadFailed"),
  });
  const isEditable = () => Boolean(!props.workspace.openDocument && props.workspace.selectedPage);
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

  return (
    <WindowChromeBar
      draggable={props.windowChrome?.draggable}
      onDragStart={props.windowChrome?.onDragStart}
      onContextMenu={props.windowChrome?.onContextMenu}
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
                onHandle={props.onVoiceHandle}
                onTranscript={props.onInsertTranscript}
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
          <Show when={props.workspace.openDocument && props.workspace.canDevelop}>
            <Button variant="primary" size="xs" onClick={() => props.workspace.onOpenIDE()}>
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
                      class={PAGE_MENU_ITEM}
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
                                    class="text-river-deep underline-offset-[0.16em] [overflow-wrap:anywhere]"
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
                    class={PAGE_MENU_ITEM}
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
        <Show when={props.windowChrome}>
          {(c) => (
            <WindowControlCluster
              hasActions={Boolean(
                isEditable() ||
                  gitHref() ||
                  (props.workspace.openDocument && props.workspace.canDevelop),
              )}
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
  workspace: KnowledgeDocumentHost;
  documentKey: string;
  draft?: KnowledgeDraft | undefined;
  validationHint?: string | undefined;
  saveState: "idle" | "saving" | "saved" | "failed";
  saveError: string;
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
  const isEditable = () => Boolean(!props.workspace.openDocument && props.workspace.selectedPage);

  return (
    <div ref={documentRoot} class="knowledge-document pt-4! pb-6!">
      <header class="knowledge-heading workspace-heading mb-3">
        <div
          class="knowledge-title-row workspace-heading-title flex min-w-0 flex-1 items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-6! [&>svg]:flex-none"
          data-long={
            (props.workspace.openDocument?.title ?? draftTitle()).length > 20 ? "true" : undefined
          }
        >
          <Icon
            name={
              props.workspace.openDocument
                ? "code"
                : (props.workspace.selectedPage?.icon ?? "knowledge")
            }
          />
          <DocumentTitle
            class={isEditable() ? "flex-1" : undefined}
            label={
              isEditable()
                ? t("knowledge.wikiPageTitle")
                : (props.workspace.openDocument?.title ?? draftTitle())
            }
            value={
              isEditable() ? draftTitle() : (props.workspace.openDocument?.title ?? draftTitle())
            }
            editable={isEditable()}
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
          <span
            class="knowledge-validation-hint mt-1 block text-sm leading-[1.35] text-ink-muted"
            role="status"
            aria-live="polite"
          >
            {props.validationHint}
          </span>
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
      <Show when={props.draft?.conflict}>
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
            onKeep={props.onKeepDraft}
            onDiscard={props.onUseSavedPage}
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
                    props.workspace.selectedPage?.body ?? "",
                    props.workspace.selectedPage?.title ?? "",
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
