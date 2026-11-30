import { createSignal, For, onCleanup, Show } from "solid-js";
import { knowledgeIcons, pageParentWouldCycle, pageSiblings } from "#knowledge-domain/page-tree";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { KnowledgePage, KnowledgePageOutline } from "./contracts";
import type { PageMove } from "./page-tree";

export function PageOrganization(props: {
  page: KnowledgePage;
  pages: KnowledgePageOutline[];
  onMove(move: PageMove): Promise<void>;
  onIcon(icon: (typeof knowledgeIcons)[number]): Promise<void>;
}) {
  const [error, setError] = createSignal("");
  const [pending, setPending] = createSignal(false);
  let menu: HTMLDetailsElement | undefined;
  const outside = (event: PointerEvent) => {
    if (event.target instanceof Node && menu?.open && !menu.contains(event.target))
      menu.open = false;
  };
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && menu?.open) {
      event.stopPropagation();
      menu.open = false;
      menu.querySelector("summary")?.focus();
    }
  };
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", closeOnEscape);
  onCleanup(() => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", closeOnEscape);
  });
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
  function reorder(direction: -1 | 1) {
    const list = siblings();
    const index = position();
    const beforeId =
      direction === -1 ? (list[index - 1]?.id ?? null) : (list[index + 2]?.id ?? null);
    void change(() =>
      props.onMove({ pageId: props.page.id, parentId: props.page.parentId ?? null, beforeId }),
    );
  }
  return (
    <details class="page-organization relative mt-0.5 flex-none" ref={menu}>
      <summary
        class="flex cursor-pointer list-none rounded-sm p-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center [&::-webkit-details-marker]:hidden [&_svg]:size-5!"
        aria-label={t("knowledge.wikiOrganizePage")}
      >
        <Icon name={props.page.icon} />
      </summary>
      <div class="page-organization-menu glass-document-popover absolute top-full left-0 z-[var(--layer-menu)] w-64 rounded-menu p-[var(--popover-padding)] text-sm pointer-coarse:w-[min(20rem,calc(100vw-2.5rem))]">
        <fieldset
          class="page-icon-options m-0 flex gap-1 border-0 p-0 [&_svg]:size-5!"
          aria-label={t("knowledge.wikiPageIcon")}
        >
          <For each={knowledgeIcons}>
            {(icon) => (
              <button
                type="button"
                class="rounded-sm p-2 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-river-deep pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                aria-label={t("knowledge.wikiUseIcon", { icon })}
                aria-pressed={props.page.icon === icon ? "true" : "false"}
                disabled={pending()}
                onClick={() => void change(() => props.onIcon(icon))}
              >
                <Icon name={icon} />
              </button>
            )}
          </For>
        </fieldset>
        <label class="grid gap-1 p-2">
          {t("knowledge.wikiMovePage")}
          <select
            class="w-full pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={t("knowledge.wikiParentPage")}
            disabled={pending()}
            value={props.page.parentId ?? ""}
            onChange={(event) => {
              const parentId = event.currentTarget.value || null;
              void change(() => props.onMove({ pageId: props.page.id, parentId, beforeId: null }));
            }}
          >
            <option value="">{t("knowledge.wikiRoot")}</option>
            <For
              each={props.pages.filter(
                (page) => !pageParentWouldCycle(props.pages, props.page.id, page.id),
              )}
            >
              {(page) => <option value={page.id}>{page.title}</option>}
            </For>
          </select>
        </label>
        <div class="page-order-actions flex gap-1">
          <button
            type="button"
            class="rounded-sm p-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            disabled={pending() || position() <= 0}
            onClick={() => reorder(-1)}
          >
            {t("knowledge.wikiMoveUp")}
          </button>
          <button
            type="button"
            class="rounded-sm p-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            disabled={pending() || position() === siblings().length - 1}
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
      </div>
    </details>
  );
}
