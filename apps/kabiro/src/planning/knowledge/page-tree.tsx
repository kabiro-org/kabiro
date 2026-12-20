import { createSignal, For, onSettled, Show, untrack } from "solid-js";
import { pageSiblings } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { plainErrorMessage } from "../../shared/command-error";
import { readLocalDraft, writeLocalDraft } from "../local-draft";
import type { KnowledgePageOutline, RepositoryDocument } from "./contracts";
import { defaultExpandedKeys } from "./draft";

export type PageMove = { pageId: string; parentId: string | null; beforeId: string | null };
type Folder = { path: string; name: string; folders: Folder[]; documents: RepositoryDocument[] };
type DropPosition = "before" | "inside" | "after";

const transferType = "application/x-kabiro-wiki-page";
const TREE_BUTTON_COMMON =
  "flex min-w-0 items-center gap-2 rounded-xs bg-transparent text-left hover:bg-code in-[.selected]:hover:bg-transparent pointer-coarse:min-h-11 [&_svg]:size-4! [&_svg]:flex-none [&_span]:overflow-hidden [&_span]:text-sm [&_span]:text-ellipsis [&_span]:whitespace-nowrap [&_span_small]:mt-1 [&_span_small]:block [&_span_small]:overflow-hidden [&_span_small]:text-xs [&_span_small]:leading-[var(--leading-body)] [&_span_small]:text-ellipsis [&_span_small]:text-ink-muted";
const TREE_EXPAND_SVG =
  "[&>svg]:transition-transform [&>svg]:duration-[var(--duration-fast)] [&>svg]:ease-standard motion-reduce:[&>svg]:transition-none aria-[expanded=false]:[&>svg]:-rotate-90";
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
    let folder = root;
    for (const name of doc.path.split("/").slice(0, -1)) {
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

const readStoredExpansion = (id: string) =>
  readLocalDraft(`wiki-tree:${id}`, (raw) =>
    Array.isArray(raw) && raw.every((k): k is string => typeof k === "string") ? raw : undefined,
  );

export function KnowledgeTree(props: {
  projectID: string;
  pages: KnowledgePageOutline[];
  documents: RepositoryDocument[];
  canDevelop: boolean;
  onSearch(): void;
  selectedPageID?: string | undefined;
  selectedDocumentPath?: string | undefined;
  onSelectPage(id: string): void;
  onPrefetchPage?: ((id: string) => void) | undefined;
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
    const { projectID: id, pages } = props;
    if (!prev || prev.projectID !== id) {
      const stored = readStoredExpansion(id);
      if (stored !== undefined)
        return { projectID: id, keys: new Set(stored), customized: true, hydratedDefaults: true };
      return {
        projectID: id,
        keys: new Set(pages.length > 0 ? defaultExpandedKeys(pages) : ["wiki"]),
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
  const [dropTarget, setDropTarget] = createSignal("");
  const [dropPosition, setDropPosition] = createSignal<DropPosition>("inside");
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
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
    writeLocalDraft(`wiki-tree:${projectID}`, [...updated.keys]);
  }
  const showNotice = (message: string) => {
    clearTimeout(noticeTimer);
    setNotice(message);
    noticeTimer = setTimeout(() => setNotice(""), 4500);
  };
  async function move(input: PageMove) {
    setDropTarget("");
    try {
      await props.onMove(input);
    } catch (cause) {
      showNotice(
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

  function dropOnPage(e: DragEvent, target: KnowledgePageOutline) {
    e.preventDefault();
    e.stopPropagation();
    const pageId = draggedPage(e);
    if (!pageId) return showNotice(t("knowledge.wikiOnlyProjectPages"));
    if (pageId === target.id) return setDropTarget("");
    const pos = pageDropPosition(
      e.clientY,
      (e.currentTarget as HTMLElement).getBoundingClientRect(),
    );
    if (pos === "inside")
      setExpandedState((cur) => ({ ...cur, keys: new Set([...cur.keys, target.id]) }));
    const siblings = pageSiblings(props.pages, target.parentId ?? null);
    const next = siblings[siblings.findIndex((s) => s.id === target.id) + 1];
    void move({
      pageId,
      parentId: pos === "inside" ? target.id : (target.parentId ?? null),
      beforeId: pos === "before" ? target.id : pos === "after" ? (next?.id ?? null) : null,
    });
  }

  const TreeLeaf = (leaf: {
    icon: KnowledgePageOutline["icon"] | "code";
    title: string;
    ariaLabel: string;
    selected: boolean;
    onClick(): void;
    onPrefetch?(): void;
  }) => (
    <button
      type="button"
      class={["tree-page", TREE_BUTTON_COMMON, "w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted"]}
      aria-current={leaf.selected ? "page" : undefined}
      aria-label={leaf.ariaLabel}
      onPointerEnter={() => leaf.onPrefetch?.()}
      onFocus={() => leaf.onPrefetch?.()}
      onClick={() => leaf.onClick()}
    >
      <Icon name={leaf.icon} />
      <span>{leaf.title}</span>
    </button>
  );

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
                onDrop={(e) => dropOnPage(e, page())}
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
                <TreeLeaf
                  icon={page().icon}
                  title={page().title}
                  ariaLabel={page().title}
                  selected={props.selectedPageID === page().id}
                  onPrefetch={() => props.onPrefetchPage?.(page().id)}
                  onClick={() => props.onSelectPage(page().id)}
                />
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
              ]}
              style={{
                "--tree-depth": branch.depth,
                "padding-inline-start": `calc(${branch.depth} * var(--space-4))`,
              }}
            >
              <span class="tree-toggle-placeholder h-[var(--window-control-size)] w-6 flex-none p-0" />
              <TreeLeaf
                icon="code"
                title={doc().title}
                ariaLabel={doc().path}
                selected={props.selectedDocumentPath === doc().path}
                onClick={() => props.onOpenDocument(doc().path)}
              />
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
            else showNotice(t("knowledge.wikiOnlyProjectPages"));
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
          class={`tree-root ${TREE_BUTTON_COMMON} ${TREE_EXPAND_SVG} mt-1 w-full px-2 py-1.5 font-medium text-ink`}
          aria-expanded={isExpanded("source") ? "true" : "false"}
          onClick={() => toggle("source")}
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
          class="wiki-tree-notice sticky bottom-0 m-0 mt-2 rounded-xs border border-line-subtle bg-panel px-3 py-2 text-xs text-ink"
          role="status"
        >
          {notice()}
        </p>
      </Show>
    </div>
  );
}
