import { createEffect, createMemo, For, onCleanup, Show, untrack } from "solid-js";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon, type IconName } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { markdownHTML } from "../editor/client";

const INLINE_ITEM_TEXTAREA_CLASS =
  "m-0 block min-h-[1.4rem] w-full min-w-0 resize-none border-0 bg-transparent p-0 font-sans text-sm leading-[1.55] text-ink shadow-none focus:bg-transparent focus:shadow-none focus:outline-none focus-visible:outline-none [field-sizing:content] [overflow-wrap:anywhere]";

type StructuredListItem = {
  readonly id: string;
  readonly text: string | (() => string);
};

type StructuredListProps = {
  items: readonly StructuredListItem[];
  editable: boolean;
  focusItemId?: string | undefined;
  onFocused?: (() => void) | undefined;
  ariaLabel?: ((index: number) => string) | undefined;
  placeholder?: string | undefined;
  emptyText?: string | undefined;
  onChange?: ((index: number, value: string, id: string) => void) | undefined;
  onAdd?: ((afterIndex?: number) => string | undefined) | undefined;
  onRemove?: ((index: number, id: string) => string | undefined) | undefined;
  onMove?: ((index: number, direction: -1 | 1, id: string) => void) | undefined;
};

function readItemText(text: string | (() => string)): string {
  return typeof text === "function" ? text() : text;
}

function createStructuredListRefs(options: {
  focusItemId: () => string | undefined;
  onFocused: () => void;
  onAdd: (afterIndex?: number) => string | undefined;
  onRemove: (index: number, id: string) => string | undefined;
}) {
  const inputRefs = new Map<string, HTMLTextAreaElement>();
  let frameId: number | undefined;

  function focusAtEnd(id: string | undefined) {
    if (!id) return;
    if (frameId !== undefined) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(() => {
      frameId = undefined;
      const el = inputRefs.get(id);
      if (!el?.isConnected) return;
      el.focus({ preventScroll: false });
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }

  onCleanup(() => {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
    inputRefs.clear();
  });

  createEffect(options.focusItemId, (id) => {
    if (!id) return;
    focusAtEnd(id);
    options.onFocused();
  });

  function bindRef(itemId: string) {
    onCleanup(() => {
      inputRefs.delete(itemId);
    });
    return (el: HTMLTextAreaElement) => {
      inputRefs.set(itemId, el);
    };
  }

  function triggerAdd(afterIndex?: number) {
    const created = options.onAdd(afterIndex);
    if (typeof created === "string") focusAtEnd(created);
  }

  function triggerRemove(index: number, id: string) {
    const fallback = options.onRemove(index, id);
    if (typeof fallback === "string") focusAtEnd(fallback);
  }

  function handleKeyDown(
    event: KeyboardEvent,
    index: number,
    id: string,
    text: string,
    hasRemove: boolean,
  ) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      triggerAdd(index);
      return;
    }
    if (event.key === "Backspace" && !text && hasRemove) {
      event.preventDefault();
      triggerRemove(index, id);
    }
  }

  return { bindRef, triggerAdd, triggerRemove, handleKeyDown };
}

function StructuredRowControls(props: {
  index: number;
  total: number;
  canMove: boolean;
  canRemove: boolean;
  moveUpAria: string;
  moveDownAria: string;
  removeAria: string;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}) {
  return (
    <Show when={props.canMove || props.canRemove}>
      <div class="flex flex-none items-center gap-0.5 opacity-0 transition-opacity duration-[var(--duration-fast)] group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100">
        <Show when={props.canMove && props.total > 1}>
          <Button
            variant="icon"
            size="xs"
            disabled={props.index === 0}
            aria-label={props.moveUpAria}
            onClick={() => props.onMove(-1)}
          >
            <Icon name="chevron-up" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            disabled={props.index === props.total - 1}
            aria-label={props.moveDownAria}
            onClick={() => props.onMove(1)}
          >
            <Icon name="chevron" />
          </Button>
        </Show>
        <Show when={props.canRemove}>
          <Button variant="icon" size="xs" aria-label={props.removeAria} onClick={props.onRemove}>
            <Icon name="close" />
          </Button>
        </Show>
      </div>
    </Show>
  );
}

function CriterionStatusBadge(props: { status: "passed" | "failed" | "unverified" }) {
  const toneClass = () =>
    props.status === "passed"
      ? "bg-success-soft text-success"
      : props.status === "failed"
        ? "bg-danger-surface text-danger"
        : "bg-chrome text-ink-muted";
  const label = () =>
    props.status === "passed"
      ? t("tickets.criteriaStatusPassed")
      : props.status === "failed"
        ? t("tickets.criteriaStatusFailed")
        : t("tickets.criteriaStatusPending");
  const iconName = (): IconName =>
    props.status === "passed"
      ? "check"
      : props.status === "failed"
        ? "alert-circle"
        : "minus-circle";
  return (
    <span
      role="img"
      class={`inline-grid size-[18px] flex-none place-items-center rounded-full [&_svg]:size-3 ${toneClass()}`}
      title={label()}
      aria-label={label()}
    >
      <Icon name={iconName()} />
    </span>
  );
}

export function AcceptanceCriteriaList(
  props: StructuredListProps & {
    reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  },
) {
  const list = createStructuredListRefs({
    focusItemId: () => props.focusItemId,
    onFocused: () => props.onFocused?.(),
    onAdd: (afterIndex) => props.onAdd?.(afterIndex),
    onRemove: (index, id) => props.onRemove?.(index, id),
  });

  const reviewByCriterion = createMemo(
    () => new Map((props.reviewCriteria ?? []).map((entry) => [entry.criterion, entry] as const)),
  );
  const hasReview = () => (props.reviewCriteria?.length ?? 0) > 0 && props.items.length > 0;
  const passedCount = createMemo(() => {
    const map = reviewByCriterion();
    let count = 0;
    for (let i = 0; i < props.items.length; i++) {
      if (map.get(i + 1)?.status === "passed") count++;
    }
    return count;
  });
  const failedCount = createMemo(() => {
    const map = reviewByCriterion();
    let count = 0;
    for (let i = 0; i < props.items.length; i++) {
      if (map.get(i + 1)?.status === "failed") count++;
    }
    return count;
  });
  const nonEmptyCount = createMemo(
    () => props.items.filter((item) => readItemText(item.text).trim().length > 0).length,
  );

  return (
    <section
      class="requirement-criteria-section mt-4 grid gap-2"
      aria-label={t("tickets.acceptanceCriteria")}
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <span
            class="inline-grid size-5 place-items-center rounded-xs bg-accent text-river-deep [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="check" />
          </span>
          <h3 class="m-0 font-sans text-xs font-semibold tracking-[0.01em] text-ink-soft">
            {t("tickets.acceptanceCriteria")}
          </h3>
        </div>
        <Show
          when={hasReview()}
          fallback={
            <Show when={nonEmptyCount() > 0}>
              <span class="inline-flex items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-[11px] font-medium leading-[1.2] tabular-nums text-ink-muted">
                {nonEmptyCount() === 1
                  ? t("tickets.criteriaCountOne", { count: 1 })
                  : t("tickets.criteriaCountOther", { count: nonEmptyCount() })}
              </span>
            </Show>
          }
        >
          <span
            class={`inline-flex items-center rounded-pill px-2 py-0.5 font-mono text-[11px] font-medium leading-[1.2] tabular-nums ${
              failedCount() > 0
                ? "bg-danger-surface text-danger"
                : passedCount() === props.items.length
                  ? "bg-success-soft text-success"
                  : "bg-metadata text-ink-muted"
            }`}
          >
            {t("tickets.criteriaPassedCount", {
              passed: passedCount(),
              total: props.items.length,
            })}
          </span>
        </Show>
      </div>

      <Show
        when={props.items.length > 0 || props.editable}
        fallback={
          <Show when={props.emptyText}>
            <p class="m-0 text-xs text-ink-faint">{props.emptyText}</p>
          </Show>
        }
      >
        <div class="requirement-criteria-card overflow-hidden rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_55%,transparent)]">
          <Show when={props.items.length > 0}>
            <ol class="m-0 list-none divide-y divide-line-subtle p-0">
              <For each={props.items} keyed={(item) => item.id}>
                {(item, index) => {
                  const itemId = untrack(() => item().id);
                  const setInputRef = list.bindRef(itemId);
                  const reviewEntry = () => reviewByCriterion().get(index() + 1);
                  const text = () => readItemText(item().text);
                  return (
                    <li
                      class="group/row flex items-start gap-2.5 px-3 py-2 transition-colors hover:bg-[color-mix(in_srgb,var(--material-card-hover)_55%,transparent)]"
                      data-criterion-status={reviewEntry()?.status}
                    >
                      <div class="mt-0.5 flex flex-none items-center gap-1.5">
                        <span class="inline-flex items-center rounded-xs bg-metadata px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-ink-muted select-none">
                          AC-{index() + 1}
                        </span>
                        <Show when={reviewEntry()}>
                          {(entry) => <CriterionStatusBadge status={entry().status} />}
                        </Show>
                      </div>

                      <div class="grid min-w-0 flex-1 gap-1">
                        <Show
                          when={props.editable}
                          fallback={
                            <div
                              class="markdown-body text-sm! leading-[1.55]! text-ink [&>p]:m-0"
                              innerHTML={markdownHTML(text())}
                            />
                          }
                        >
                          <Textarea
                            ref={setInputRef}
                            class={INLINE_ITEM_TEXTAREA_CLASS}
                            rows={1}
                            aria-label={
                              props.ariaLabel
                                ? props.ariaLabel(index())
                                : t("tickets.criteriaItemAria", { index: index() + 1 })
                            }
                            placeholder={props.placeholder ?? t("tickets.criteriaAddPlaceholder")}
                            value={text()}
                            onValueChange={(nextValue) =>
                              props.onChange?.(index(), nextValue, item().id)
                            }
                            onKeyDown={(event) =>
                              list.handleKeyDown(
                                event,
                                index(),
                                item().id,
                                text(),
                                Boolean(props.onRemove),
                              )
                            }
                          />
                        </Show>

                        <Show when={reviewEntry()?.evidence}>
                          {(evidence) => (
                            <Collapsible class="text-xs">
                              <CollapsibleTrigger class="cursor-pointer select-none border-0 bg-transparent p-0 text-xs font-medium text-ink-faint shadow-none hover:text-ink">
                                {t("tickets.criteriaEvidence")}
                              </CollapsibleTrigger>
                              <CollapsiblePanel>
                                <p class="m-0 mt-1 rounded-xs bg-chrome px-2.5 py-2 text-xs leading-[1.5] text-ink-muted [overflow-wrap:anywhere]">
                                  {evidence()}
                                </p>
                              </CollapsiblePanel>
                            </Collapsible>
                          )}
                        </Show>
                      </div>

                      <Show when={props.editable}>
                        <StructuredRowControls
                          index={index()}
                          total={props.items.length}
                          canMove={Boolean(props.onMove)}
                          canRemove={Boolean(props.onRemove)}
                          moveUpAria={t("tickets.criteriaMoveUpAria", { index: index() + 1 })}
                          moveDownAria={t("tickets.criteriaMoveDownAria", { index: index() + 1 })}
                          removeAria={t("tickets.criteriaRemoveAria", { index: index() + 1 })}
                          onMove={(direction) => props.onMove?.(index(), direction, item().id)}
                          onRemove={() => list.triggerRemove(index(), item().id)}
                        />
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ol>
          </Show>

          <Show when={props.editable && props.onAdd}>
            <Button
              variant="ghost"
              size="sm"
              class={`min-h-[34px] w-full justify-start px-3 py-1.5 text-ink-faint${props.items.length > 0 ? " rounded-none border-t border-line-subtle" : " rounded-sm"}`}
              onClick={() => list.triggerAdd()}
            >
              <Icon name="plus" />
              <span>{t("tickets.criteriaAddButton")}</span>
            </Button>
          </Show>
        </div>
      </Show>
    </section>
  );
}

export function OutOfScopeList(props: StructuredListProps) {
  const list = createStructuredListRefs({
    focusItemId: () => props.focusItemId,
    onFocused: () => props.onFocused?.(),
    onAdd: (afterIndex) => props.onAdd?.(afterIndex),
    onRemove: (index, id) => props.onRemove?.(index, id),
  });

  const nonEmptyCount = createMemo(
    () => props.items.filter((item) => readItemText(item.text).trim().length > 0).length,
  );

  return (
    <Show
      when={props.items.length > 0}
      fallback={
        <Show
          when={props.editable && props.onAdd}
          fallback={
            <Show when={props.emptyText}>
              <section class="requirement-out-of-scope-section mt-3 grid gap-1">
                <h3 class="m-0 font-sans text-xs font-medium text-ink-muted">
                  {t("tickets.outOfScope")}
                </h3>
                <p class="m-0 text-xs text-ink-faint">{props.emptyText}</p>
              </section>
            </Show>
          }
        >
          <div class="mt-2.5 flex items-center">
            <Button
              variant="pill"
              size="xs"
              class="ticket-canvas-suggestion text-ink-faint"
              onClick={() => list.triggerAdd()}
            >
              <Icon name="plus" />
              <span>{t("tickets.outOfScopeAddButton")}</span>
            </Button>
          </div>
        </Show>
      }
    >
      <section
        class="requirement-out-of-scope-section mt-3.5 grid gap-1.5"
        aria-label={t("tickets.outOfScope")}
      >
        <div class="flex items-center justify-between gap-2">
          <h3 class="m-0 font-sans text-xs font-medium text-ink-muted">
            {t("tickets.outOfScope")}
          </h3>
          <Show when={nonEmptyCount() > 0}>
            <span class="inline-flex min-w-5 items-center justify-center rounded-pill bg-metadata px-1.5 py-0.5 font-mono text-[11px] font-medium leading-[1.2] tabular-nums text-ink-faint">
              {nonEmptyCount()}
            </span>
          </Show>
        </div>

        <ul class="m-0 list-none divide-y divide-line-subtle/70 border-t border-b border-line-subtle/70 p-0">
          <For each={props.items} keyed={(item) => item.id}>
            {(item, index) => {
              const itemId = untrack(() => item().id);
              const setInputRef = list.bindRef(itemId);
              const text = () => readItemText(item().text);
              return (
                <li class="group/row flex items-start gap-2.5 py-1.5">
                  <span
                    class="mt-0.5 flex-none select-none font-mono text-xs leading-[1.4] text-ink-faint"
                    aria-hidden="true"
                  >
                    —
                  </span>
                  <div class="min-w-0 flex-1">
                    <Show
                      when={props.editable}
                      fallback={
                        <div
                          class="markdown-body text-sm! leading-[1.55]! text-ink-muted [&>p]:m-0"
                          innerHTML={markdownHTML(text())}
                        />
                      }
                    >
                      <Textarea
                        ref={setInputRef}
                        class={`${INLINE_ITEM_TEXTAREA_CLASS} text-ink-soft!`}
                        rows={1}
                        aria-label={
                          props.ariaLabel
                            ? props.ariaLabel(index())
                            : t("tickets.outOfScopeItemAria", { index: index() + 1 })
                        }
                        placeholder={props.placeholder ?? t("tickets.outOfScopePlaceholder")}
                        value={text()}
                        onValueChange={(nextValue) =>
                          props.onChange?.(index(), nextValue, item().id)
                        }
                        onKeyDown={(event) =>
                          list.handleKeyDown(
                            event,
                            index(),
                            item().id,
                            text(),
                            Boolean(props.onRemove),
                          )
                        }
                      />
                    </Show>
                  </div>
                  <Show when={props.editable}>
                    <StructuredRowControls
                      index={index()}
                      total={props.items.length}
                      canMove={Boolean(props.onMove)}
                      canRemove={Boolean(props.onRemove)}
                      moveUpAria={t("tickets.outOfScopeMoveUpAria", { index: index() + 1 })}
                      moveDownAria={t("tickets.outOfScopeMoveDownAria", { index: index() + 1 })}
                      removeAria={t("tickets.outOfScopeRemoveAria", { index: index() + 1 })}
                      onMove={(direction) => props.onMove?.(index(), direction, item().id)}
                      onRemove={() => list.triggerRemove(index(), item().id)}
                    />
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>

        <Show when={props.editable && props.onAdd}>
          <Button
            variant="ghost"
            size="xs"
            class="w-fit px-1 text-ink-faint"
            onClick={() => list.triggerAdd()}
          >
            <Icon name="plus" />
            <span>{t("tickets.outOfScopeAddButton")}</span>
          </Button>
        </Show>
      </section>
    </Show>
  );
}
