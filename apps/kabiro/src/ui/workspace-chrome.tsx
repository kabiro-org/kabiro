import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "./icon";

export function DesktopEmpty(props: { onChoose(): void }) {
  return (
    <div class="desktop-empty grid h-full place-items-center content-center gap-3 text-center text-ink-muted">
      <p class="m-0 rounded-control bg-chrome px-4 py-2 text-ink [backdrop-filter:var(--backdrop-chrome)]">
        {t("common.desktopEmptyMessage")}
      </p>
      <button type="button" class="quiet-button" onClick={props.onChoose}>
        {t("common.desktopEmptyChooseProject")}
      </button>
    </div>
  );
}

export function WindowHeading(props: {
  eyebrow: string;
  title: string;
  titleID?: string;
  description?: string;
  onClose?: () => void;
}) {
  return (
    <header class="window-heading flex items-start justify-between gap-4 border-0 border-b border-line-subtle px-5 pt-4 pb-3 max-[760px]:px-4 max-[760px]:py-3">
      <div>
        <p class="m-0 mb-1.5 font-mono text-xs font-medium tracking-[0.08em] text-river-deep uppercase">
          {props.eyebrow}
        </p>
        <h2
          id={props.titleID}
          class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.05] font-normal tracking-[-0.02em] italic"
        >
          {props.title}
        </h2>
        <Show when={props.description}>
          <span class="mt-2 block max-w-[44rem] text-sm leading-[1.6] text-ink-muted">
            {props.description}
          </span>
        </Show>
      </div>
      <Show when={props.onClose}>
        {(onClose) => (
          <button
            type="button"
            class="bare-icon"
            aria-label={t("common.closeWorkspace")}
            title={t("common.closeWorkspace")}
            onClick={() => onClose()()}
          >
            <Icon name="close" />
          </button>
        )}
      </Show>
    </header>
  );
}
