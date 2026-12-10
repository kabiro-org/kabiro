import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { pageSiblings } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { plainErrorMessage } from "../../shared/command-error";
import type { KnowledgePageOutline, RepositoryDocument } from "./contracts";
import { defaultExpandedKeys } from "./draft";

export type PageMove = { pageId: string; parentId: string | null; beforeId: string | null };
type Folder = { path: string; name: string; folders: Folder[]; documents: RepositoryDocument[] };
function repositoryFolders(documents: readonly RepositoryDocument[]): Folder {
  const root: Folder = {
    path: "",
    name: t("knowledge.wikiRepositoryDocuments"),
    folders: [],
    documents: [],
  };
  for (const document of documents) {
    const parts = document.path.split("/");
    parts.pop();
    let folder = root;
    for (const name of parts) {
      const path = folder.path ? `${folder.path}/${name}` : name;
      let child = folder.folders.find((entry) => entry.path === path);
      if (!child) {
        child = { path, name, folders: [], documents: [] };
        folder.folders.push(child);
      }
      folder = child;
    }
    folder.documents.push(document);
  }
  return root;
}

const transferType = "application/x-kabiro-wiki-page";
type DropPosition = "before" | "inside" | "after";

const WIKI_TREE_KEYFRAMES = `
@keyframes wiki-movement-rejected {
  25% { transform: translateX(calc(-1 * var(--space-1))); }
  75% { transform: translateX(var(--space-1)); }
}
@keyframes wiki-notice-enter {
  from { opacity: 0; transform: translateY(var(--space-2)); }
  to { opacity: 1; transform: translateY(0); }
}
`;

const TREE_BUTTON_COMMON =
  "flex min-w-0 items-center gap-2 rounded-xs bg-transparent text-left hover:bg-code in-[.selected]:hover:bg-transparent pointer-coarse:min-h-11 [&_svg]:size-4! [&_svg]:flex-none [&_span]:overflow-hidden [&_span]:text-sm [&_span]:text-ellipsis [&_span]:whitespace-nowrap [&_span_small]:mt-1 [&_span_small]:block [&_span_small]:overflow-hidden [&_span_small]:text-xs [&_span_small]:leading-[var(--leading-body)] [&_span_small]:text-ellipsis [&_span_small]:text-ink-muted";

const TREE_EXPAND_SVG =
  "[&>svg]:transition-transform [&>svg]:duration-[var(--duration-fast)] [&>svg]:ease-standard motion-reduce:[&>svg]:transition-none aria-[expanded=false]:[&>svg]:-rotate-90";

const MOVEMENT_REJECTED_CLASS =
  "movement-rejected animate-[wiki-movement-rejected_var(--duration-fast)_var(--ease-standard)_2] motion-reduce:animate-none";

const DROP_TARGET_CLASS = "drop-target bg-accent shadow-[inset_0_0_0_1px_var(--color-river-deep)]";

const DROP_POSITION_CLASSES: Record<DropPosition, string> = {
  inside: "drop-inside bg-accent shadow-[inset_0_0_0_1px_var(--color-river-deep)]",
  before:
    "drop-before before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-[calc(var(--tree-depth,0)*var(--space-3))] before:h-0.5 before:bg-river-deep before:content-['']",
  after:
    "drop-after after:pointer-events-none after:absolute after:right-0 after:bottom-0 after:left-[calc(var(--tree-depth,0)*var(--space-3))] after:h-0.5 after:bg-river-deep after:content-['']",
};

function computePageDropMove(
  pageId: string,
  page: KnowledgePageOutline,
  pages: readonly KnowledgePageOutline[],
  position: DropPosition,
): PageMove {
  const siblings = pageSiblings(pages, page.parentId ?? null);
  const next = siblings[siblings.findIndex((sibling) => sibling.id === page.id) + 1];
  const beforeId =
    position === "before" ? page.id : position === "after" ? (next?.id ?? null) : null;
  return {
    pageId,
    parentId: position === "inside" ? page.id : (page.parentId ?? null),
    beforeId,
  };
}

function pageDropPosition(y: number, top: number, height: number): DropPosition {
  const fraction = (y - top) / height;
  return fraction < 0.25 ? "before" : fraction > 0.75 ? "after" : "inside";
}
export function KnowledgeTree(props: {
  projectID: string;
  pages: KnowledgePageOutline[];
  documents: RepositoryDocument[];
  canDevelop: boolean;
  onSearch(): void;
  selectedPageID?: string | undefined;
  selectedDocumentPath?: string | undefined;
  search: boolean;
  snippet(id: string): string | undefined;
  onSelectPage(id: string): void;
  onOpenDocument(path: string): void;
  onLoadDocuments?: (() => Promise<void>) | undefined;
  onMove(move: PageMove): Promise<void>;
}) {
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set(["wiki"]));
  let hasStoredExpansion = false;
  let initializedProjectID: string | undefined;
  const [documentsLoading, setDocumentsLoading] = createSignal(false);
  const [documentsError, setDocumentsError] = createSignal("");
  createEffect(
    () => props.canDevelop && expanded().has("source") && props.projectID,
    (projectID) => {
      if (!projectID || !props.onLoadDocuments) return;
      let disposed = false;
      setDocumentsLoading(true);
      setDocumentsError("");
      void props
        .onLoadDocuments()
        .catch((cause: unknown) => {
          if (!disposed)
            setDocumentsError(
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("knowledge.wikiCodeDocsLoadFailed"),
            );
        })
        .finally(() => {
          if (!disposed) setDocumentsLoading(false);
        });
      return () => {
        disposed = true;
      };
    },
  );
  const [notice, setNotice] = createSignal("");
  const [rejected, setRejected] = createSignal("");
  const [dropTarget, setDropTarget] = createSignal("");
  const [dropPosition, setDropPosition] = createSignal<DropPosition>("inside");
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let shakeTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    clearTimeout(noticeTimer);
    clearTimeout(shakeTimer);
  });
  createChangeEffect(
    () => props.projectID,
    (id) => {
      let storedKeys: string[] | undefined;
      try {
        const stored: unknown = JSON.parse(localStorage.getItem(`wiki-tree:${id}`) ?? "null");
        if (Array.isArray(stored) && stored.every((key) => typeof key === "string"))
          storedKeys = stored;
      } catch {
        /* Browser storage is optional. */
      }
      hasStoredExpansion = storedKeys !== undefined;
      initializedProjectID = hasStoredExpansion ? id : undefined;
      setExpanded(new Set(storedKeys ?? ["wiki"]));
    },
  );
  createChangeEffect(
    () => ({ id: props.projectID, pages: props.pages }),
    ({ id, pages }) => {
      if (hasStoredExpansion || initializedProjectID === id || pages.length === 0) return;
      initializedProjectID = id;
      const defaults = defaultExpandedKeys(pages);
      if (defaults.length > 1) {
        setExpanded((current) => new Set([...current, ...defaults]));
      }
    },
  );
  const isExpanded = (key: string) => props.search || expanded().has(key);
  function toggle(key: string) {
    hasStoredExpansion = true;
    initializedProjectID = props.projectID;
    const keys = new Set(expanded());
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    setExpanded(keys);
    try {
      localStorage.setItem(`wiki-tree:${props.projectID}`, JSON.stringify([...keys]));
    } catch {
      /* Navigation works without storage. */
    }
  }
  function reject(key: string, message = t("knowledge.wikiReadOnlyDocs")) {
    clearTimeout(noticeTimer);
    clearTimeout(shakeTimer);
    setNotice(message);
    setRejected(key);
    shakeTimer = setTimeout(() => setRejected(""), 400);
    noticeTimer = setTimeout(() => setNotice(""), 4500);
  }
  async function move(input: PageMove) {
    setDropTarget("");
    try {
      await props.onMove(input);
    } catch (cause) {
      reject(
        input.pageId,
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("knowledge.wikiPageMoveFailed"),
      );
    }
  }
  function draggedPage(event: DragEvent) {
    try {
      const input: unknown = JSON.parse(event.dataTransfer?.getData(transferType) ?? "null");
      if (!input || typeof input !== "object" || !("projectID" in input) || !("pageID" in input))
        return;
      if (input.projectID !== props.projectID || typeof input.pageID !== "string") return;
      return input.pageID;
    } catch {
      return;
    }
  }
  function PageBranch(branch: { parentID: string | null; depth: number }) {
    const children = () =>
      props.search && branch.parentID === null
        ? [...props.pages].sort((a, b) => a.title.localeCompare(b.title))
        : pageSiblings(props.pages, branch.parentID);
    return (
      <For each={children()}>
        {(page) => {
          const hasChildren = () =>
            !props.search && props.pages.some((child) => child.parentId === page.id);
          return (
            <div class="wiki-branch">
              <section
                aria-label={t("knowledge.wikiMovePageNamed", { title: page.title })}
                class={`wiki-tree-row relative flex min-w-0 items-center rounded-xs ps-[calc(var(--tree-depth,0)*var(--space-3))]${props.selectedPageID === page.id ? " selected bg-accent text-ink" : ""}${rejected() === page.id ? ` ${MOVEMENT_REJECTED_CLASS}` : ""}${dropTarget() === page.id ? ` ${DROP_POSITION_CLASSES[dropPosition()]}` : ""}`}
                data-drop-position={dropTarget() === page.id ? dropPosition() : undefined}
                style={{ "--tree-depth": branch.depth }}
                draggable={props.search ? "false" : "true"}
                onDragStart={(event) => {
                  event.dataTransfer?.setData(
                    transferType,
                    JSON.stringify({ projectID: props.projectID, pageID: page.id }),
                  );
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDropTarget("")}
                onDragOver={(event) => {
                  if (event.dataTransfer?.types.includes(transferType)) {
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    setDropPosition(pageDropPosition(event.clientY, rect.top, rect.height));
                    setDropTarget(page.id);
                  }
                }}
                onDragLeave={(event) => {
                  if (
                    event.relatedTarget instanceof Node &&
                    event.currentTarget.contains(event.relatedTarget)
                  )
                    return;
                  if (dropTarget() === page.id) setDropTarget("");
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const pageId = draggedPage(event);
                  if (!pageId) {
                    reject(page.id, t("knowledge.wikiOnlyProjectPages"));
                    return;
                  }
                  if (pageId === page.id) {
                    setDropTarget("");
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  const position = pageDropPosition(event.clientY, rect.top, rect.height);
                  if (position === "inside") setExpanded(new Set([...expanded(), page.id]));
                  void move(computePageDropMove(pageId, page, props.pages, position));
                }}
              >
                <Show
                  when={hasChildren()}
                  fallback={
                    <span class="tree-toggle-placeholder h-[var(--window-control-size)] w-6 flex-none p-0" />
                  }
                >
                  <button
                    type="button"
                    class={`tree-toggle ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} h-[var(--window-control-size)] min-h-0 w-6 flex-none justify-center p-0 text-ink-muted pointer-coarse:min-w-11`}
                    aria-label={t("knowledge.wikiToggleChildren", { title: page.title })}
                    aria-expanded={isExpanded(page.id) ? "true" : "false"}
                    onClick={() => toggle(page.id)}
                  >
                    <Icon name="chevron" />
                  </button>
                </Show>
                <button
                  type="button"
                  class={`tree-page ${TREE_BUTTON_COMMON} w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted`}
                  aria-current={props.selectedPageID === page.id ? "page" : undefined}
                  aria-label={page.title}
                  onClick={() => props.onSelectPage(page.id)}
                >
                  <Icon name={page.icon} />
                  <span>
                    {page.title}
                    <Show when={props.search}>
                      <small>{props.snippet(page.id)}</small>
                    </Show>
                  </span>
                </button>
              </section>
              <Show when={hasChildren() && isExpanded(page.id)}>
                <PageBranch parentID={page.id} depth={branch.depth + 1} />
              </Show>
            </div>
          );
        }}
      </For>
    );
  }
  function SourceBranch(branch: { folder: Folder; depth: number }) {
    return (
      <>
        <For each={[...branch.folder.folders].sort((a, b) => a.name.localeCompare(b.name))}>
          {(folder) => (
            <div>
              <button
                type="button"
                class={`tree-folder ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} w-full py-1.5 ps-[calc(var(--space-2)+var(--tree-depth,0)*var(--space-3))] pe-2 text-ink-muted`}
                style={{ "--tree-depth": branch.depth }}
                aria-expanded={isExpanded(`source:${folder.path}`) ? "true" : "false"}
                onClick={() => toggle(`source:${folder.path}`)}
              >
                <Icon name="chevron" />
                <span>{folder.name}</span>
              </button>
              <Show when={isExpanded(`source:${folder.path}`)}>
                <SourceBranch folder={folder} depth={branch.depth + 1} />
              </Show>
            </div>
          )}
        </For>
        <For each={branch.folder.documents}>
          {(document) => (
            <section
              aria-label={t("knowledge.wikiSourcePath", { path: document.path })}
              class={`wiki-tree-row relative flex min-w-0 items-center rounded-xs ps-[calc(var(--tree-depth,0)*var(--space-3))]${props.selectedDocumentPath === document.path ? " selected bg-accent text-ink" : ""}${rejected() === document.path ? ` ${MOVEMENT_REJECTED_CLASS}` : ""}`}
              style={{ "--tree-depth": branch.depth }}
              draggable="true"
              onDragStart={(event) => {
                event.preventDefault();
                reject(document.path);
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                reject(document.path);
              }}
            >
              <span class="tree-toggle-placeholder h-[var(--window-control-size)] w-6 flex-none p-0" />
              <button
                type="button"
                class={`tree-page ${TREE_BUTTON_COMMON} w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted`}
                aria-current={props.selectedDocumentPath === document.path ? "page" : undefined}
                aria-label={document.path}
                onClick={() => props.onOpenDocument(document.path)}
              >
                <Icon name="ticket" />
                <span>
                  {document.title}
                  <Show when={props.search}>
                    <small>
                      {document.path}
                      <br />
                      {props.snippet(`document:${document.path}`)}
                    </small>
                  </Show>
                </span>
              </button>
            </section>
          )}
        </For>
      </>
    );
  }
  return (
    <div class="knowledge-tree flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto px-1.5 pt-2 pb-3 [&>small]:mx-2 [&>small]:mt-2 [&>small]:mb-0.5 [&>small]:font-sans [&>small]:text-xs [&>small]:leading-[var(--leading-label)] [&>small]:font-medium [&>small]:text-ink-muted [&_button.selected]:bg-accent [&_button.selected]:text-ink">
      <style>{WIKI_TREE_KEYFRAMES}</style>
      <div class="wiki-root-row flex items-center gap-1">
        <button
          type="button"
          class={`tree-root ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} mt-1 flex-1 px-2 py-1.5 font-medium text-ink${dropTarget() === "wiki" ? ` ${DROP_TARGET_CLASS}` : ""}`}
          aria-expanded={isExpanded("wiki") ? "true" : "false"}
          onClick={() => toggle("wiki")}
          onDragOver={(event) => {
            if (event.dataTransfer?.types.includes(transferType)) {
              event.preventDefault();
              setDropTarget("wiki");
            }
          }}
          onDragLeave={() => setDropTarget("")}
          onDrop={(event) => {
            event.preventDefault();
            const pageId = draggedPage(event);
            if (pageId) void move({ pageId, parentId: null, beforeId: null });
            else reject("wiki", t("knowledge.wikiOnlyProjectPages"));
          }}
        >
          <Icon name="chevron" />
          <span>{t("common.wiki")}</span>
        </button>
        <button
          type="button"
          class={`tree-search-button ${TREE_BUTTON_COMMON} h-[var(--window-control-size)] min-h-0 w-[var(--window-control-size)] flex-none justify-center px-2 py-1.5 text-ink-muted pointer-coarse:min-w-11`}
          aria-label={t("knowledge.wikiSearch")}
          title={t("knowledge.wikiSearch")}
          onClick={props.onSearch}
        >
          <Icon name="search" />
        </button>
      </div>
      <Show when={isExpanded("wiki")}>
        <PageBranch parentID={null} depth={0} />
      </Show>
      <Show when={props.canDevelop}>
        <button
          type="button"
          class={`tree-root ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} mt-1 w-full px-2 py-1.5 font-medium text-ink${rejected() === "source" ? ` ${MOVEMENT_REJECTED_CLASS}` : ""}`}
          aria-expanded={isExpanded("source") ? "true" : "false"}
          onClick={() => toggle("source")}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            reject("source");
          }}
        >
          <Icon name="chevron" />
          <span>{t("knowledge.wikiCodeDocs")}</span>
        </button>
        <Show when={isExpanded("source")}>
          <SourceBranch folder={repositoryFolders(props.documents)} depth={0} />
          <Show when={documentsLoading()}>
            <p class="tree-empty m-2 text-xs text-ink-muted" role="status">
              {t("knowledge.wikiLoadingCodeDocs")}
            </p>
          </Show>
          <Show when={documentsError()}>
            <p class="tree-empty m-2 text-xs text-ink-muted" role="status">
              {documentsError()}
            </p>
          </Show>
          <Show when={props.documents.length === 0 && !documentsLoading() && !documentsError()}>
            <p class="tree-empty m-2 text-xs text-ink-muted">{t("knowledge.wikiNoCodeDocs")}</p>
          </Show>
        </Show>
      </Show>
      <Show when={notice()}>
        <p
          class="wiki-tree-notice sticky bottom-0 m-0 mt-2 rounded-xs border border-line-subtle bg-panel px-3 py-2 text-xs text-ink animate-[wiki-notice-enter_var(--duration-fast)_var(--ease-standard)] motion-reduce:animate-none"
          role="status"
        >
          {notice()}
        </p>
      </Show>
    </div>
  );
}
