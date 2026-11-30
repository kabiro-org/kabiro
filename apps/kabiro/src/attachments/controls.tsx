import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";

export function AttachmentFiles(props: {
  horizontal: boolean;
  count: number;
  scope: string;
  children: JSX.Element;
}) {
  const id = `attachment-files-${crypto.randomUUID()}`;
  const [overflow, setOverflow] = createSignal(false);
  const [left, setLeft] = createSignal(false);
  const [right, setRight] = createSignal(false);
  let list: HTMLUListElement | undefined;
  let shell: HTMLDivElement | undefined;
  let resize: ResizeObserver | undefined;
  let disposed = false;
  const measure = () => {
    if (!list || disposed) return;
    setOverflow(list.scrollWidth > (shell?.clientWidth ?? list.clientWidth) + 1);
    setLeft(list.scrollLeft > 1);
    setRight(list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
  };
  const scroll = (direction: number) =>
    list?.scrollBy({ left: direction * list.clientWidth * 0.8 });
  createEffect(
    () => [props.count, props.scope] as const,
    (current, previous) => {
      queueMicrotask(() => {
        if (disposed) return;
        if (list && current[1] !== previous?.[1]) list.scrollLeft = 0;
        measure();
      });
    },
  );
  onCleanup(() => {
    disposed = true;
    resize?.disconnect();
  });
  return (
    <div
      class={`attachment-files min-w-0 w-full basis-full ${props.horizontal ? "attachment-strip flex items-center gap-1" : "block"}`}
      ref={shell}
    >
      <Show when={props.horizontal && overflow()}>
        <button
          type="button"
          class="quiet-button attachment-scroll attachment-scroll-back grid place-items-center flex-none size-[var(--control-height)] p-1 rounded-control cursor-pointer max-[480px]:hidden [&>svg]:size-[var(--control-icon-size)] [&>svg]:rotate-90"
          aria-label={t("common.attachmentScrollLeft")}
          title={t("common.attachmentScrollLeft")}
          aria-controls={id}
          disabled={!left()}
          onClick={() => scroll(-1)}
        >
          <Icon name="chevron" />
        </button>
      </Show>
      <ul
        class={`attachment-pending-list gap-2 m-0 list-none ${
          props.horizontal
            ? "flex flex-1 flex-nowrap min-w-0 overflow-x-auto overscroll-x-contain p-1 scroll-px-1 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]"
            : "grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] basis-full p-0"
        }`}
        aria-label={t("common.attachmentPreparedListAria")}
        id={id}
        tabindex={props.horizontal ? 0 : undefined}
        ref={(element) => {
          list = element;
          resize = new ResizeObserver(measure);
          resize.observe(element);
          queueMicrotask(measure);
        }}
        onScroll={measure}
        onKeyDown={(event) => {
          if (!props.horizontal || event.target !== event.currentTarget) return;
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            scroll(event.key === "ArrowLeft" ? -1 : 1);
          } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            event.currentTarget.scrollLeft =
              event.key === "Home" ? 0 : event.currentTarget.scrollWidth;
          }
        }}
      >
        {props.children}
      </ul>
      <Show when={props.horizontal && overflow()}>
        <button
          type="button"
          class="quiet-button attachment-scroll attachment-scroll-next grid place-items-center flex-none size-[var(--control-height)] p-1 rounded-control cursor-pointer max-[480px]:hidden [&>svg]:size-[var(--control-icon-size)] [&>svg]:-rotate-90"
          aria-label={t("common.attachmentScrollRight")}
          title={t("common.attachmentScrollRight")}
          aria-controls={id}
          disabled={!right()}
          onClick={() => scroll(1)}
        >
          <Icon name="chevron" />
        </button>
      </Show>
    </div>
  );
}
