import { createSignal, For, onCleanup, Show } from "solid-js";
import { pageSiblings } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { plainErrorMessage } from "../../shared/command-error";
import { scopedSignal } from "../local-draft";
import type { KnowledgePageOutline, RepositoryDocument } from "./contracts";
import { defaultExpandedKeys } from "./draft";

export type PageMove = { pageId: string; parentId: string | null; beforeId: string | null };
type DropPosition = "before" | "inside" | "after";

const TRANSFER = "application/x-kabiro-wiki-page";
const TREE_BTN =
  "flex min-w-0 items-center gap-2 rounded-xs bg-transparent text-left hover:bg-code in-[.selected]:hover:bg-transparent [&_svg]:size-4! [&_svg]:flex-none [&_span]:overflow-hidden [&_span]:text-sm [&_span]:text-ellipsis [&_span]:whitespace-nowrap";
const TREE_EXPAND =
  "[&>svg]:transition-transform [&>svg]:duration-[var(--duration-fast)] aria-[expanded=false]:[&>svg]:-rotate-90";
const DROP_POS: Record<DropPosition, string> = {
  inside: "drop-inside bg-accent shadow-[inset_0_0_0_1px_var(--color-river-deep)]",
  before:
    "drop-before before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-[calc(var(--tree-depth,0)*var(--space-3))] before:h-0.5 before:bg-river-deep before:content-['']",
  after:
    "drop-after after:pointer-events-none after:absolute after:right-0 after:bottom-0 after:left-[calc(var(--tree-depth,0)*var(--space-3))] after:h-0.5 after:bg-river-deep after:content-['']",
};

const dropPos = (y: number, rect: DOMRect): DropPosition => {
  const f = (y - rect.top) / rect.height;
  return f < 0.25 ? "before" : f > 0.75 ? "after" : "inside";
};

export function KnowledgeTree(props: {
  projectID: string;
  pages: KnowledgePageOutline[];
  documents: RepositoryDocument[];
  canDevelop: boolean;
  onSearch(): void;
  onCreatePage(): void;
  selectedPageID?: string | undefined;
  selectedDocumentPath?: string | undefined;
  onSelectPage(id: string): void;
  onOpenDocument(path: string): void;
  onLoadDocuments?: (() => Promise<void>) | undefined;
  onMove(move: PageMove): Promise<void>;
}) {
  const [expanded, setExpanded] = scopedSignal(
    () => `${props.projectID}:${props.pages.length > 0 ? 1 : 0}`,
    () => new Set(props.pages.length > 0 ? defaultExpandedKeys(props.pages) : ["wiki"]),
  );
  const [docsLoading, setDocsLoading] = createSignal(false);
  const [docsError, setDocsError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [dropTarget, setDropTarget] = createSignal("");
  const [dropPosition, setDropPosition] = createSignal<DropPosition>("inside");
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const isOpen = (key: string) => expanded().has(key);
  const toggle = (key: string) => {
    const next = new Set(expanded());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setExpanded(next);
    if (key === "source" && next.has("source") && props.canDevelop && props.onLoadDocuments) {
      setDocsLoading(true);
      setDocsError("");
      void props
        .onLoadDocuments()
        .catch((c: unknown) => {
          if (!disposed)
            setDocsError(
              c instanceof Error
                ? plainErrorMessage(c.message)
                : t("knowledge.wikiCodeDocsLoadFailed"),
            );
        })
        .finally(() => {
          if (!disposed) setDocsLoading(false);
        });
    }
  };

  async function move(input: PageMove) {
    setDropTarget("");
    setNotice("");
    try {
      await props.onMove(input);
    } catch (cause) {
      setNotice(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("knowledge.wikiPageMoveFailed"),
      );
    }
  }

  function draggedPage(event: DragEvent) {
    try {
      const data = JSON.parse(event.dataTransfer?.getData(TRANSFER) ?? "null") as {
        projectID?: unknown;
        pageID?: unknown;
      } | null;
      return data?.projectID === props.projectID && typeof data.pageID === "string"
        ? data.pageID
        : undefined;
    } catch {
      return undefined;
    }
  }

  function dropOnPage(e: DragEvent, target: KnowledgePageOutline) {
    e.preventDefault();
    e.stopPropagation();
    const pageId = draggedPage(e);
    if (!pageId) return setNotice(t("knowledge.wikiOnlyProjectPages"));
    if (pageId === target.id) return setDropTarget("");
    const pos = dropPos(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect());
    if (pos === "inside") setExpanded((cur) => new Set([...cur, target.id]));
    const siblings = pageSiblings(props.pages, target.parentId ?? null);
    const next = siblings[siblings.findIndex((s) => s.id === target.id) + 1];
    void move({
      pageId,
      parentId: pos === "inside" ? target.id : (target.parentId ?? null),
      beforeId: pos === "before" ? target.id : pos === "after" ? (next?.id ?? null) : null,
    });
  }

  function PageBranch(branch: { parentID: string | null; depth: number }) {
    return (
      <For each={pageSiblings(props.pages, branch.parentID)} keyed={(p) => p.id}>
        {(page) => {
          const hasChildren = () => props.pages.some((c) => c.parentId === page().id);
          return (
            <div class="wiki-branch">
              <section
                aria-label={t("knowledge.wikiMovePageNamed", { title: page().title })}
                class={[
                  "wiki-tree-row relative flex min-w-0 items-center rounded-xs",
                  { "selected bg-accent text-ink": Boolean(props.selectedPageID === page().id) },
                  dropTarget() === page().id ? ` ${DROP_POS[dropPosition()]}` : "",
                ]}
                data-drop-position={dropTarget() === page().id ? dropPosition() : undefined}
                style={{
                  "--tree-depth": branch.depth,
                  "padding-inline-start": `calc(${branch.depth} * var(--space-4))`,
                }}
                draggable="true"
                onDragStart={(e) => {
                  e.dataTransfer?.setData(
                    TRANSFER,
                    JSON.stringify({ projectID: props.projectID, pageID: page().id }),
                  );
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDropTarget("")}
                onDragOver={(e) => {
                  if (!e.dataTransfer?.types.includes(TRANSFER)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setDropPosition(dropPos(e.clientY, e.currentTarget.getBoundingClientRect()));
                  setDropTarget(page().id);
                }}
                onDragLeave={(e) => {
                  if (
                    !(
                      e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)
                    ) &&
                    dropTarget() === page().id
                  )
                    setDropTarget("");
                }}
                onDrop={(e) => dropOnPage(e, page())}
              >
                <Show
                  when={hasChildren()}
                  fallback={
                    <span class="tree-toggle-placeholder h-[var(--window-control-size)] w-6 flex-none" />
                  }
                >
                  <button
                    type="button"
                    class={[
                      "tree-toggle",
                      TREE_BTN,
                      TREE_EXPAND,
                      "h-[var(--window-control-size)] min-h-0 w-6 flex-none justify-center p-0 text-ink-muted",
                    ]}
                    aria-label={t("knowledge.wikiToggleChildren", { title: page().title })}
                    aria-expanded={isOpen(page().id) ? "true" : "false"}
                    onClick={() => toggle(page().id)}
                  >
                    <Icon name="chevron" />
                  </button>
                </Show>
                <button
                  type="button"
                  class={["tree-page", TREE_BTN, "w-full flex-1 py-1.5 ps-1 pe-2 text-ink-muted"]}
                  aria-current={props.selectedPageID === page().id ? "page" : undefined}
                  aria-label={page().title}
                  onClick={() => props.onSelectPage(page().id)}
                >
                  <Icon name={page().icon} />
                  <span>{page().title}</span>
                </button>
              </section>
              <Show when={hasChildren() && isOpen(page().id)}>
                <PageBranch parentID={page().id} depth={branch.depth + 1} />
              </Show>
            </div>
          );
        }}
      </For>
    );
  }

  const sourceEmpty = () =>
    docsLoading()
      ? t("knowledge.wikiLoadingCodeDocs")
      : docsError() || (props.documents.length === 0 ? t("knowledge.wikiNoCodeDocs") : "");

  return (
    <div class="knowledge-tree flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto px-1.5 pt-2 pb-3 [&_button.selected]:bg-accent [&_button.selected]:text-ink">
      <div class="wiki-root-row flex items-center gap-1">
        <button
          type="button"
          class={`tree-root ${TREE_BTN} ${TREE_EXPAND} mt-1 flex-1 px-2 py-1.5 font-medium text-ink${dropTarget() === "wiki" ? " drop-target bg-accent shadow-[inset_0_0_0_1px_var(--color-river-deep)]" : ""}`}
          aria-expanded={isOpen("wiki") ? "true" : "false"}
          onClick={() => toggle("wiki")}
          onDragOver={(e) => {
            if (e.dataTransfer?.types.includes(TRANSFER)) {
              e.preventDefault();
              setDropTarget("wiki");
            }
          }}
          onDragLeave={() => setDropTarget("")}
          onDrop={(e) => {
            e.preventDefault();
            const pageId = draggedPage(e);
            if (pageId) void move({ pageId, parentId: null, beforeId: null });
            else setNotice(t("knowledge.wikiOnlyProjectPages"));
          }}
        >
          <Icon name="chevron" />
          <span>{t("common.wiki")}</span>
        </button>
        <button
          type="button"
          class={[
            "tree-create-button",
            TREE_BTN,
            "h-[var(--window-control-size)] min-h-0 w-[var(--window-control-size)] flex-none justify-center px-2 py-1.5 text-ink-muted",
          ]}
          aria-label={t("knowledge.wikiNewPage")}
          title={t("knowledge.wikiNewPage")}
          onClick={() => props.onCreatePage()}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          class={[
            "tree-search-button",
            TREE_BTN,
            "h-[var(--window-control-size)] min-h-0 w-[var(--window-control-size)] flex-none justify-center px-2 py-1.5 text-ink-muted",
          ]}
          aria-label={t("knowledge.wikiSearch")}
          title={t("knowledge.wikiSearch")}
          onClick={() => props.onSearch()}
        >
          <Icon name="search" />
        </button>
      </div>
      <Show when={isOpen("wiki")}>
        <PageBranch parentID={null} depth={0} />
      </Show>
      <Show when={props.canDevelop}>
        <button
          type="button"
          class={`tree-root ${TREE_BTN} ${TREE_EXPAND} mt-1 w-full px-2 py-1.5 font-medium text-ink`}
          aria-expanded={isOpen("source") ? "true" : "false"}
          onClick={() => toggle("source")}
        >
          <Icon name="chevron" />
          <span>{t("knowledge.wikiCodeDocs")}</span>
        </button>
        <Show when={isOpen("source")}>
          <For each={props.documents} keyed={(doc) => doc.path}>
            {(doc) => (
              <button
                type="button"
                class={[
                  "tree-page wiki-tree-row",
                  TREE_BTN,
                  "w-full py-1.5 ps-6 pe-2 text-ink-muted",
                  {
                    "selected bg-accent text-ink": Boolean(
                      props.selectedDocumentPath === doc().path,
                    ),
                  },
                ]}
                aria-current={props.selectedDocumentPath === doc().path ? "page" : undefined}
                aria-label={doc().path}
                title={doc().path}
                onClick={() => props.onOpenDocument(doc().path)}
              >
                <Icon name="code" />
                <span>{doc().path}</span>
              </button>
            )}
          </For>
          <Show when={sourceEmpty()}>
            {(msg) => (
              <p
                class="tree-empty m-2 text-xs text-ink-muted"
                role={docsLoading() || docsError() ? "status" : undefined}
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
