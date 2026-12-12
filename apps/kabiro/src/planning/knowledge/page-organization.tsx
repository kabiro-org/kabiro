import { createSignal, For, Show } from "solid-js";
import { knowledgeIcons, pageParentWouldCycle, pageSiblings } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { ChoiceSelect } from "../../app/ui/select";
import { plainErrorMessage } from "../../shared/command-error";
import type { KnowledgePage, KnowledgePageOutline } from "./contracts";
import type { PageMove } from "./page-tree";

const ICON_LABEL_KEYS = {
  knowledge: "knowledge.wikiIconKnowledge",
  home: "knowledge.wikiIconHome",
  ticket: "knowledge.wikiIconTicket",
  ide: "knowledge.wikiIconIde",
  preview: "knowledge.wikiIconPreview",
  settings: "knowledge.wikiIconSettings",
} as const satisfies Record<(typeof knowledgeIcons)[number], string>;

const ORDER_BUTTON_CLASS =
  "flex-1 rounded-sm border border-line-subtle bg-transparent px-2.5 py-1.5 text-sm text-ink transition-colors hover:bg-chrome-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent pointer-coarse:min-h-11 pointer-coarse:min-w-11";

export function PageOrganization(props: {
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
    <div class="page-organization relative mt-0.5 flex-none">
      <Popover>
        <PopoverTrigger
          class="flex min-h-0 cursor-pointer rounded-sm border-0 bg-transparent p-1 shadow-none pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center [&_svg]:size-5!"
          aria-label={t("knowledge.wikiOrganizePage")}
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
                  .filter((page) => !pageParentWouldCycle(props.pages, props.page.id, page.id))
                  .map((page) => ({ value: page.id, label: page.title })),
              ]}
              onChange={(value) => {
                const parentId = value || null;
                void change(() =>
                  props.onMove({ pageId: props.page.id, parentId, beforeId: null }),
                );
              }}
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
