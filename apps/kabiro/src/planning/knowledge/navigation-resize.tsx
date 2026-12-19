import { bindDrag } from "@ui-sdk/core";
import { onCleanup } from "solid-js";
import { t } from "../../app/i18n/client";

const minimum = 168;
const maximum = 360;
const initial = 224;
const bounded = (value: number) => Math.min(maximum, Math.max(minimum, value));

export function readWikiNavWidth(projectID: string): number {
  if (typeof window === "undefined") return initial;
  try {
    return bounded(Number(window.localStorage.getItem(`wiki-width:${projectID}`)) || initial);
  } catch {
    return initial;
  }
}

export function WikiNavigationResize(props: {
  projectID: string;
  width: number;
  onWidthChange(width: number): void;
}) {
  let activeDrag: (() => void) | undefined;

  function update(value: number) {
    const next = bounded(value);
    props.onWidthChange(next);
    try {
      window.localStorage.setItem(`wiki-width:${props.projectID}`, String(next));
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
      aria-valuenow={props.width}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        activeDrag?.();
        const startWidth = props.width;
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
            ? props.width - 16
            : event.key === "ArrowRight"
              ? props.width + 16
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
