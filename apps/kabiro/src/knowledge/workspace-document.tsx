import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Show } from "solid-js";
import { withoutRepeatedTitle } from "#knowledge-domain/document-merge";
import type { knowledgeIcons } from "#knowledge-domain/page-tree";
import { MarkdownEditor } from "../editor/markdown-editor";
import { MarkdownReader } from "../editor/markdown-reader";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";
import { SaveFeedback } from "../ui/feedback";
import { WorkspaceActionBar } from "../ui/workspace-actions";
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
  let pageMenu: HTMLDivElement | undefined;

  const draftTitle = () => props.draft?.title ?? "";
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
  createEffect(
    () => pageMenuOpen(),
    (open) => {
      if (!open) return;
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && !pageMenu?.contains(event.target))
          setPageMenuOpen(false);
      };
      const menu = pageMenu?.querySelector<HTMLElement>(".knowledge-page-menu");
      const opener = pageMenu?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger");
      const dispose = menu
        ? bindPopoverKeyboard(menu, opener ?? undefined, () => setPageMenuOpen(false))
        : undefined;
      document.addEventListener("pointerdown", outside);
      return () => {
        document.removeEventListener("pointerdown", outside);
        dispose?.();
      };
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
            <textarea
              class="m-0 min-h-0 w-full min-w-0 flex-1 resize-none rounded-xs border-0 bg-transparent p-0 font-display text-2xl leading-[1.15] font-normal tracking-[var(--tracking-tight)] text-ink italic shadow-none [field-sizing:content] [overflow-wrap:anywhere]"
              aria-label={t("knowledge.wikiPageTitle")}
              rows={1}
              maxlength={200}
              value={draftTitle()}
              onInput={(event) => props.onChangeDraft("title", event.currentTarget.value)}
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
              pageMenu = element;
              props.onPageMenuRef(element);
            }}
          >
            <Show when={props.selectedPage && !props.openDocument}>
              <button
                type="button"
                class="workspace-action workspace-menu-trigger"
                aria-label={t("knowledge.wikiPageOptions")}
                title={t("knowledge.wikiPageOptions")}
                aria-haspopup="menu"
                aria-expanded={pageMenuOpen() ? "true" : "false"}
                onClick={() => setPageMenuOpen((open) => !open)}
              >
                <Icon name="more" />
              </button>
              <Show when={pageMenuOpen()}>
                <div
                  class="knowledge-page-menu glass-document-popover absolute top-full right-0 z-[var(--layer-menu)] min-w-48 rounded-menu p-[var(--menu-padding)]"
                  role="menu"
                  aria-label={t("knowledge.wikiPageOptions")}
                >
                  <Show when={!props.editing}>
                    <button
                      type="button"
                      class={PAGE_MENU_ITEM_CLASS}
                      role="menuitem"
                      onClick={() => {
                        setPageMenuOpen(false);
                        props.onBeginEdit();
                        requestAnimationFrame(() =>
                          documentRoot
                            ?.querySelector<HTMLTextAreaElement>(".knowledge-title-row textarea")
                            ?.focus({ preventScroll: true }),
                        );
                      }}
                    >
                      <Icon name="file" />
                      {t("knowledge.wikiEditPage")}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class={PAGE_MENU_ITEM_CLASS}
                    role="menuitem"
                    onClick={() => {
                      setPageMenuOpen(false);
                      props.onOpenHistory();
                    }}
                  >
                    <Icon name="history" />
                    {t("knowledge.wikiHistory")}
                  </button>
                  <button
                    type="button"
                    class={PAGE_MENU_ITEM_CLASS}
                    role="menuitem"
                    disabled={
                      props.pending ||
                      ["pending", "running"].includes(props.generation?.state ?? "")
                    }
                    title={t("knowledge.wikiUpdateTooltip")}
                    onClick={() => {
                      setPageMenuOpen(false);
                      props.onGenerate();
                    }}
                  >
                    <Icon name="refresh" />
                    {t("knowledge.wikiUpdateProject")}
                  </button>
                  <Show when={props.editing}>
                    <button
                      type="button"
                      class={PAGE_MENU_ITEM_CLASS}
                      role="menuitem"
                      onClick={() => {
                        setPageMenuOpen(false);
                        props.onStopEdit();
                      }}
                    >
                      <Icon name="knowledge" />
                      {t("knowledge.wikiReadPage")}
                    </button>
                  </Show>
                  <Show when={props.canDevelop}>
                    <button
                      type="button"
                      class={PAGE_MENU_ITEM_CLASS}
                      role="menuitem"
                      aria-disabled={sourcesLoading() ? "true" : undefined}
                      onClick={() => void loadSources()}
                    >
                      <Icon name="link" />
                      {sourcesLoading()
                        ? t("knowledge.wikiLoadingSources")
                        : t("knowledge.wikiSources")}
                    </button>
                    <Show when={sources()}>
                      {(items) => (
                        <fieldset
                          class="knowledge-menu-sources m-0 grid max-h-64 min-w-0 gap-2 overflow-auto border-0 p-2 text-xs"
                          aria-label={t("knowledge.wikiSources")}
                        >
                          <For each={items()}>
                            {(citation) => (
                              <a
                                class="text-river-deep underline-offset-[0.16em] [overflow-wrap:anywhere] pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                                role="menuitem"
                                href={repositoryLink(
                                  props.repositoryURL,
                                  citation.commitSha,
                                  citation.path,
                                )}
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
                    <Show when={sourcesError()}>
                      <fieldset
                        class="knowledge-menu-sources m-0 grid max-h-64 min-w-0 gap-2 overflow-auto border-0 p-2 text-xs"
                        aria-label={t("knowledge.wikiSources")}
                      >
                        <p role="alert">{sourcesError()}</p>
                      </fieldset>
                    </Show>
                  </Show>
                  <button
                    type="button"
                    class={PAGE_MENU_ITEM_CLASS}
                    role="menuitem"
                    disabled={props.pending || props.dirty}
                    onClick={() => {
                      setPageMenuOpen(false);
                      props.onArchive();
                    }}
                  >
                    <Icon name="trash" />
                    {t("knowledge.wikiArchivePage")}
                  </button>
                </div>
              </Show>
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
              state={
                props.saveState === "failed" || props.saveError
                  ? "error"
                  : props.saveState === "saving"
                    ? "saving"
                    : props.dirty
                      ? "dirty"
                      : props.saveState === "saved"
                        ? "saved"
                        : "idle"
              }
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
        <section
          class="knowledge-compare mb-2 rounded-sm border border-line-subtle p-3 text-sm"
          aria-label={t("knowledge.wikiCompareChanges")}
        >
          <p class="m-0 mb-3">{t("knowledge.wikiConflictNotice")}</p>
          <div class="grid grid-cols-2 gap-3 @max-[601px]/workspace:grid-cols-1">
            <article>
              <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiYourDraft")}</h3>
              <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">{draftBody()}</pre>
            </article>
            <article>
              <h3 class="m-0 mb-1.5 text-sm font-semibold">{t("knowledge.wikiSavedPage")}</h3>
              <pre class="overflow-auto [font:inherit] whitespace-pre-wrap">
                {withoutRepeatedTitle(
                  props.selectedPage?.currentBody ?? "",
                  props.selectedPage?.title ?? "",
                )}
              </pre>
            </article>
          </div>
          <button
            type="button"
            class="quiet-button"
            onClick={() => {
              props.onKeepDraft();
              setCompareOpen(false);
            }}
          >
            {t("knowledge.wikiKeepDraft")}
          </button>
          <button
            type="button"
            class="quiet-button"
            onClick={() => {
              props.onUseSavedPage();
              setCompareOpen(false);
            }}
          >
            {t("knowledge.wikiUseSavedPage")}
          </button>
        </section>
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
