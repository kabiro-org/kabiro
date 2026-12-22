import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";

export type IDEChromeState = {
  readonly ready: boolean;
  readonly activeFile: string | undefined;
  readonly activeDirty: boolean;
  readonly branch: string | undefined;
  readonly ahead?: number | undefined;
  readonly behind?: number | undefined;
  readonly livePreviewLabel?: string | undefined;
  readonly failedServiceLabel?: string | undefined;
  readonly sidebarOpen: boolean;
  readonly consoleOpen: boolean;
  readonly openQuickOpen: () => void;
  readonly openLivePreview?: (() => void) | undefined;
  readonly openFailedServiceLogs?: (() => void) | undefined;
  readonly openLocalIDE?: (() => void) | undefined;
  readonly toggleSidebar: () => void;
  readonly toggleConsole: () => void;
};

export function IDEChromeCenterPill(props: {
  chrome: IDEChromeState | undefined;
  maxWidthClass?: string | undefined;
}) {
  return (
    <Show when={props.chrome?.ready ? props.chrome : undefined}>
      {(c) => (
        <Button
          variant="pill"
          size="xs"
          aria-label={t("workspace.ideQuickOpen")}
          data-tip={t("workspace.ideQuickOpen")}
          data-tip-kbd={formatShortcut("mod+p")}
          data-tip-speed="quick"
          class={`h-7 ${props.maxWidthClass ?? "max-w-[min(320px,38vw)]"} gap-2 px-2.5 font-mono text-[11.5px] font-normal text-ink-muted [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-faint`}
          onClick={() => c().openQuickOpen()}
        >
          <Icon name="search" />
          <span class="min-w-0 truncate">{t("workspace.ideSearchFilesPlaceholder")}</span>
          <kbd class="ms-0.5 hidden flex-none rounded-xs border border-line-subtle bg-chrome px-1 py-px font-mono text-[10px] leading-none text-ink-faint sm:inline-flex">
            {formatShortcut("mod+p")}
          </kbd>
        </Button>
      )}
    </Show>
  );
}

export function IDEChromeLayoutToggles(props: { chrome: IDEChromeState | undefined }) {
  return (
    <Show when={props.chrome?.ready ? props.chrome : undefined}>
      {(c) => (
        <div class="flex flex-none items-center gap-0.5">
          <Show when={c().livePreviewLabel && c().openLivePreview}>
            <Button
              variant="pill"
              size="xs"
              data-tip={t("workspace.ideLivePreview")}
              data-tip-speed="quick"
              class="me-1 h-6 min-h-6 gap-1.5 px-2 text-[11px] font-medium text-ink"
              onClick={() => c().openLivePreview?.()}
            >
              <span class="size-1.5 flex-none rounded-full bg-success" aria-hidden="true" />
              <span>{t("common.preview")}</span>
              <Icon name="arrow-up-right" />
            </Button>
          </Show>
          <Show when={!c().livePreviewLabel && c().failedServiceLabel && c().openFailedServiceLogs}>
            <Button
              variant="pill"
              size="xs"
              data-tip={`View logs for ${c().failedServiceLabel}`}
              data-tip-speed="quick"
              class="me-1 h-6 min-h-6 gap-1.5 border-line-danger/50 bg-danger-surface/60 px-2 text-[11px] font-medium text-danger"
              onClick={() => c().openFailedServiceLogs?.()}
            >
              <span class="size-1.5 flex-none rounded-full bg-danger" aria-hidden="true" />
              <span>{c().failedServiceLabel} failed</span>
            </Button>
          </Show>
          <Show when={c().openLocalIDE}>
            <Button
              variant="icon"
              size="sm"
              aria-label={t("workspace.localAgentTitle")}
              data-tip={t("workspace.localAgentTitle")}
              data-tip-speed="quick"
              onClick={() => c().openLocalIDE?.()}
            >
              <Icon name="monitor" />
            </Button>
          </Show>
          <Button
            variant="icon"
            size="sm"
            aria-label={t("workspace.ideToggleSidebar")}
            aria-pressed={c().sidebarOpen ? "true" : "false"}
            data-tip={t("workspace.ideToggleSidebar")}
            data-tip-kbd={formatShortcut("mod+b")}
            data-tip-speed="quick"
            class={c().sidebarOpen ? "text-ink" : undefined}
            onClick={() => c().toggleSidebar()}
          >
            <Icon name="sidebar-left" />
          </Button>
          <Button
            variant="icon"
            size="sm"
            aria-label={t("workspace.ideToggleConsole")}
            aria-pressed={c().consoleOpen ? "true" : "false"}
            data-tip={t("workspace.ideToggleConsole")}
            data-tip-kbd={formatShortcut("ctrl+`")}
            data-tip-speed="quick"
            class={c().consoleOpen ? "text-ink" : undefined}
            onClick={() => c().toggleConsole()}
          >
            <Icon name="terminal" />
          </Button>
        </div>
      )}
    </Show>
  );
}
