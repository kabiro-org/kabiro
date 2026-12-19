import { createSignal, For, onSettled, Show, untrack } from "solid-js";
import { pageSiblings } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { plainErrorMessage } from "../../shared/command-error";
import type { KnowledgePageOutline, RepositoryDocument } from "./contracts";
import { defaultExpandedKeys } from "./draft";

export type PageMove = { pageId: string; parentId: string | null; beforeId: string | null };
type Folder = { path: string; name: string; folders: Folder[]; documents: RepositoryDocument[] };
type DropPosition = "before" | "inside" | "after";

const transferType = "application/x-kabiro-wiki-page";
const WIKI_TREE_KEYFRAMES = `@keyframes wiki-movement-rejected{25%{transform:translateX(calc(-1 * var(--space-1)))}75%{transform:translateX(var(--space-1))}}@keyframes wiki-notice-enter{from{opacity:0;transform:translateY(var(--space-2))}to{opacity:1;transform:translateY(0)}}`;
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

function repositoryFolders(documents: readonly RepositoryDocument[]): Folder {
  const root: Folder = {
    path: "",
    name: t("knowledge.wikiRepositoryDocuments"),
    folders: [],
    documents: [],
  };
  for (const doc of documents) {
    const parts = doc.path.split("/").slice(0, -1);
    let folder = root;
    for (const name of parts) {
      const path = folder.path ? `${folder.path}/${name}` : name;
      let child = folder.folders.find((e) => e.path === path);
      if (!child) {
        child = { path, name, folders: [], documents: [] };
        folder.folders.push(child);
      }
      folder = child;
    }
    folder.documents.push(doc);
  }
  return root;
}

const pageDropPosition = (y: number, rect: DOMRect): DropPosition => {
  const f = (y - rect.top) / rect.height;
  return f < 0.25 ? "before" : f > 0.75 ? "after" : "inside";
};

function computePageDropMove(
  pageId: string,
  page: KnowledgePageOutline,
  pages: readonly KnowledgePageOutline[],
  position: DropPosition,
): PageMove {
  const siblings = pageSiblings(pages, page.parentId ?? null);
  const next = siblings[siblings.findIndex((s) => s.id === page.id) + 1];
  return {
    pageId,
    parentId: position === "inside" ? page.id : (page.parentId ?? null),
    beforeId: position === "before" ? page.id : position === "after" ? (next?.id ?? null) : null,
  };
}

function readStoredExpansion(id: string): string[] | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(`wiki-tree:${id}`) ?? "null");
    if (Array.isArray(stored) && stored.every((k) => typeof k === "string")) return stored;
  } catch {
    /* Browser storage is optional. */
  }
  return undefined;
}

export function KnowledgeTree(props: {
  projectID: string;
  pages: KnowledgePageOutline[];
  documents: RepositoryDocument[];
  canDevelop: boolean;
  onSearch(): void;
  selectedPageID?: string | undefined;
  selectedDocumentPath?: string | undefined;
  onSelectPage(id: string): void;
  onOpenDocument(path: string): void;
  onLoadDocuments?: (() => Promise<void>) | undefined;
  onMove(move: PageMove): Promise<void>;
}) {
  type ExpandedState = {
    projectID: string;
    keys: Set<string>;
    customized: boolean;
    hydratedDefaults: boolean;
  };
  const [expandedState, setExpandedState] = createSignal<ExpandedState>((prev) => {
    const id = props.projectID;
    const pages = props.pages;
    if (!prev || prev.projectID !== id) {
      const stored = readStoredExpansion(id);
      if (stored !== undefined) {
        return { projectID: id, keys: new Set(stored), customized: true, hydratedDefaults: true };
      }
      const keys = new Set(pages.length > 0 ? defaultExpandedKeys(pages) : ["wiki"]);
      return {
        projectID: id,
        keys,
        customized: false,
        hydratedDefaults: pages.length > 0,
      };
    }
    if (!prev.customized && !prev.hydratedDefaults && pages.length > 0) {
      const defaults = defaultExpandedKeys(pages);
      return {
        projectID: id,
        keys: defaults.length > 1 ? new Set([...prev.keys, ...defaults]) : prev.keys,
        customized: false,
        hydratedDefaults: true,
      };
    }
    return prev;
  });
  const expanded = () => expandedState().keys;
  const [documentsLoading, setDocumentsLoading] = createSignal(false);
  const [documentsError, setDocumentsError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [rejected, setRejected] = createSignal("");
  const [dropTarget, setDropTarget] = createSignal("");
  const [dropPosition, setDropPosition] = createSignal<DropPosition>("inside");
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let shakeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function loadSourceDocuments() {
    if (!props.canDevelop || !props.projectID || !props.onLoadDocuments) return;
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
  }

  onSettled(() => {
    disposed = false;
    if (expanded().has("source")) loadSourceDocuments();
    return () => {
      disposed = true;
      clearTimeout(noticeTimer);
      clearTimeout(shakeTimer);
    };
  });

  const isExpanded = (key: string) => expanded().has(key);
  function toggle(key: string) {
    const projectID = untrack(() => props.projectID);
    const updated = setExpandedState((cur) => {
      const keys = new Set(cur.keys);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      return { projectID, keys, customized: true, hydratedDefaults: true };
    });
    if (key === "source" && updated.keys.has("source")) loadSourceDocuments();
    try {
      localStorage.setItem(`wiki-tree:${projectID}`, JSON.stringify([...updated.keys]));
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
      if (
        input &&
        typeof input === "object" &&
        "projectID" in input &&
        "pageID" in input &&
        input.projectID === props.projectID &&
        typeof input.pageID === "string"
      )
        return input.pageID;
    } catch {
      /* Ignore malformed drop payloads. */
    }
    return undefined;
  }

  function PageBranch(branch: { parentID: string | null; depth: number }) {
    return (
      <For each={pageSiblings(props.pages, branch.parentID)} keyed={(page) => page.id}>
        {(page) => {
          const hasChildren = () => props.pages.some((c) => c.parentId === page().id);
          return (
            <div class="wiki-branch">
              <section
                aria-label={t("knowledge.wikiMovePageNamed", { title: page().title })}
                class={[
                  "wiki-tree-row relative flex min-w-0 items-center rounded-xs",
                  { "selected bg-accent text-ink": Boolean(props.selectedPageID === page().id) },
                  rejected() === page().id ? ` ${MOVEMENT_REJECTED_CLASS}` : "",
                  dropTarget() === page().id ? ` ${DROP_POSITION_CLASSES[dropPosition()]}` : "",
                ]}
                data-drop-position={dropTarget() === page().id ? dropPosition() : undefined}
                style={{
                  "--tree-depth": branch.depth,
                  "padding-inline-start": `calc(${branch.depth} * var(--space-4))`,
                }}
                draggable="true"
                onDragStart={(e) => {
                  e.dataTransfer?.setData(
                    transferType,
                    JSON.stringify({ projectID: props.projectID, pageID: page().id }),
                  );
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDropTarget("")}
                onDragOver={(e) => {
                  if (!e.dataTransfer?.types.includes(transferType)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDropPosition(
                    pageDropPosition(e.clientY, e.currentTarget.getBoundingClientRect()),
                  );
                  setDropTarget(page().id);
                }}
                onDragLeave={(e) => {
                  if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))
                    return;
                  if (dropTarget() === page().id) setDropTarget("");
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const pageId = draggedPage(e);
                  if (!pageId) return reject(page().id, t("knowledge.wikiOnlyProjectPages"));
                  if (pageId === page().id) return setDropTarget("");
                  const pos = pageDropPosition(e.clientY, e.currentTarget.getBoundingClientRect());
                  if (pos === "inside")
                    setExpandedState((cur) => ({
                      ...cur,
                      keys: new Set([...cur.keys, page().id]),
                    }));
                  void move(computePageDropMove(pageId, page(), props.pages, pos));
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
                    class={[
                      "tree-toggle",
                      TREE_BUTTON_COMMON,
                      TREE_EXPAND_SVG,
                      "h-[var(--window-control-size)] min-h-0 w-6 flex-none justify-center p-0 text-ink-muted pointer-coarse:min-w-11",
                    ]}
                    aria-label={t("knowledge.wikiToggleChildren", { title: page().title })}
                    aria-expanded={isExpanded(page().id) ? "true" : "false"}
                    onClick={() => toggle(page().id)}
                  >
                    <Icon name="chevron" />
                  </button>
                </Show>
                <button
                  type="button"
                  class={[
                    "tree-page",
                    TREE_BUTTON_COMMON,
                    "w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted",
                  ]}
                  aria-current={props.selectedPageID === page().id ? "page" : undefined}
                  aria-label={page().title}
                  onClick={() => props.onSelectPage(page().id)}
                >
                  <Icon name={page().icon} />
                  <span>{page().title}</span>
                </button>
              </section>
              <Show when={hasChildren() && isExpanded(page().id)}>
                <PageBranch parentID={page().id} depth={branch.depth + 1} />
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
        <For
          each={[...branch.folder.folders].sort((a, b) => a.name.localeCompare(b.name))}
          keyed={(folder) => folder.path}
        >
          {(folder) => (
            <div>
              <button
                type="button"
                class={[
                  "tree-folder",
                  TREE_BUTTON_COMMON,
                  TREE_EXPAND_SVG,
                  "w-full py-1.5 pe-2 text-ink-muted",
                ]}
                style={{
                  "--tree-depth": branch.depth,
                  "padding-inline-start": `calc(var(--space-2) + ${branch.depth} * var(--space-4))`,
                }}
                aria-expanded={isExpanded(`source:${folder().path}`) ? "true" : "false"}
                onClick={() => toggle(`source:${folder().path}`)}
              >
                <Icon name="chevron" />
                <span>{folder().name}</span>
              </button>
              <Show when={isExpanded(`source:${folder().path}`)}>
                <SourceBranch folder={folder()} depth={branch.depth + 1} />
              </Show>
            </div>
          )}
        </For>
        <For each={branch.folder.documents} keyed={(doc) => doc.path}>
          {(doc) => (
            <section
              aria-label={t("knowledge.wikiSourcePath", { path: doc().path })}
              class={[
                "wiki-tree-row relative flex min-w-0 items-center rounded-xs",
                {
                  "selected bg-accent text-ink": Boolean(props.selectedDocumentPath === doc().path),
                },
                rejected() === doc().path ? ` ${MOVEMENT_REJECTED_CLASS}` : "",
              ]}
              style={{
                "--tree-depth": branch.depth,
                "padding-inline-start": `calc(${branch.depth} * var(--space-4))`,
              }}
              draggable="true"
              onDragStart={(e) => {
                e.preventDefault();
                reject(doc().path);
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                reject(doc().path);
              }}
            >
              <span class="tree-toggle-placeholder h-[var(--window-control-size)] w-6 flex-none p-0" />
              <button
                type="button"
                class={[
                  "tree-page",
                  TREE_BUTTON_COMMON,
                  "w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted",
                ]}
                aria-current={props.selectedDocumentPath === doc().path ? "page" : undefined}
                aria-label={doc().path}
                onClick={() => props.onOpenDocument(doc().path)}
              >
                <Icon name="code" />
                <span>{doc().title}</span>
              </button>
            </section>
          )}
        </For>
      </>
    );
  }

  const sourceEmptyText = () =>
    documentsLoading()
      ? t("knowledge.wikiLoadingCodeDocs")
      : documentsError() || (props.documents.length === 0 ? t("knowledge.wikiNoCodeDocs") : "");

  return (
    <div class="knowledge-tree flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto px-1.5 pt-2 pb-3 [&>small]:mx-2 [&>small]:mt-2 [&>small]:mb-0.5 [&>small]:font-sans [&>small]:text-xs [&>small]:leading-[var(--leading-label)] [&>small]:font-medium [&>small]:text-ink-muted [&_button.selected]:bg-accent [&_button.selected]:text-ink">
      <style>{WIKI_TREE_KEYFRAMES}</style>
      <div class="wiki-root-row flex items-center gap-1">
        <button
          type="button"
          class={`tree-root ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} mt-1 flex-1 px-2 py-1.5 font-medium text-ink${dropTarget() === "wiki" ? ` ${DROP_TARGET_CLASS}` : ""}`}
          aria-expanded={isExpanded("wiki") ? "true" : "false"}
          onClick={() => toggle("wiki")}
          onDragOver={(e) => {
            if (e.dataTransfer?.types.includes(transferType)) {
              e.preventDefault();
              setDropTarget("wiki");
            }
          }}
          onDragLeave={() => setDropTarget("")}
          onDrop={(e) => {
            e.preventDefault();
            const pageId = draggedPage(e);
            if (pageId) void move({ pageId, parentId: null, beforeId: null });
            else reject("wiki", t("knowledge.wikiOnlyProjectPages"));
          }}
        >
          <Icon name="chevron" />
          <span>{t("common.wiki")}</span>
        </button>
        <button
          type="button"
          class={[
            "tree-search-button",
            TREE_BUTTON_COMMON,
            "h-[var(--window-control-size)] min-h-0 w-[var(--window-control-size)] flex-none justify-center px-2 py-1.5 text-ink-muted pointer-coarse:min-w-11",
          ]}
          aria-label={t("knowledge.wikiSearch")}
          title={t("knowledge.wikiSearch")}
          onClick={() => props.onSearch()}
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
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            reject("source");
          }}
        >
          <Icon name="chevron" />
          <span>{t("knowledge.wikiCodeDocs")}</span>
        </button>
        <Show when={isExpanded("source")}>
          <SourceBranch folder={repositoryFolders(props.documents)} depth={0} />
          <Show when={sourceEmptyText()}>
            {(msg) => (
              <p
                class="tree-empty m-2 text-xs text-ink-muted"
                role={documentsLoading() || documentsError() ? "status" : undefined}
              >
                {msg()}
              </p>
            )}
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
