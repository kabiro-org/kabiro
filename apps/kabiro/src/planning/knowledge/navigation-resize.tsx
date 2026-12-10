import { bindDrag } from "@ui-sdk/core";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";

const minimum = 168;
const maximum = 360;
const initial = 224;
const bounded = (value: number) => Math.min(maximum, Math.max(minimum, value));

export function WikiNavigationResize(props: {
  projectID: string;
  workspace(): HTMLDivElement | undefined;
}) {
  const [width, setWidth] = createSignal(initial);
  let activeDrag: (() => void) | undefined;

  createChangeEffect(
    () => props.projectID,
    (id) => {
      let value = initial;
      try {
        value = Number(localStorage.getItem(`wiki-width:${id}`)) || initial;
      } catch {
        /* Optional storage. */
      }
      setWidth(bounded(value));
    },
  );
  createEffect(width, (value) => {
    props.workspace()?.style.setProperty("--wiki-nav-width", `${value}px`);
  });

  function update(value: number) {
    const next = bounded(value);
    setWidth(next);
    try {
      localStorage.setItem(`wiki-width:${props.projectID}`, String(next));
    } catch {
      /* Resizing remains available. */
    }
  }

  onCleanup(() => activeDrag?.());

  return (
    // biome-ignore lint/a11y/useSemanticElements: An adjustable window splitter is not a document rule.
    <div
      class="wiki-navigation-resize cursor-col-resize touch-none bg-transparent hover:bg-river-deep focus-visible:bg-river-deep max-[761px]:hidden"
      role="separator"
      tabindex="0"
      aria-label={t("knowledge.wikiNavigationWidth")}
      aria-orientation="vertical"
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={width()}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        activeDrag?.();
        const startWidth = width();
        const startX = event.clientX;
        activeDrag = bindDrag(event.currentTarget, event, {
          cancelOnEscape: true,
          onMove: (sample) => {
            update(startWidth + sample.x - startX);
          },
          onEnd: (_endEvent, canceled) => {
            activeDrag = undefined;
            if (canceled) update(startWidth);
          },
        });
      }}
      onKeyDown={(event) => {
        const next =
          event.key === "ArrowLeft"
            ? width() - 16
            : event.key === "ArrowRight"
              ? width() + 16
              : event.key === "Home"
                ? minimum
                : event.key === "End"
                  ? maximum
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        update(next);
      }}
    />
  );
}
