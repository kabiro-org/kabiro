import { bindLayer } from "@ui-sdk/core";
import { For, onCleanup } from "solid-js";
import { formatDateTime, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";

export type DocumentVersion = {
  id: string;
  label: string;
  state: string;
  createdAt: string | undefined;
  author: string | undefined;
};

export function VersionHistory(props: {
  label: string;
  versions: readonly DocumentVersion[];
  selectedID: string | undefined;
  loading?: boolean;
  opener?: HTMLElement | undefined;
  onSelect(id: string): void;
  onClose(): void;
}) {
  let panel: HTMLElement | undefined;
  const origin = props.opener ?? document.activeElement;
  const close = () => {
    props.onClose();
    if (origin instanceof HTMLElement && origin.isConnected)
      queueMicrotask(() => origin.focus({ preventScroll: true }));
  };
  let unbindLayer: (() => void) | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    unbindLayer?.();
  });
  return (
    <aside
      ref={(element) => {
        panel = element;
        queueMicrotask(() => {
          if (disposed || !element.isConnected) return;
          unbindLayer?.();
          unbindLayer = bindLayer(element, {
            contains: () => true,
            onDismiss: (reason) => {
              if (reason !== "escape-key") return;
              const workspace = panel?.closest(".workspace-window");
              if (workspace?.contains(document.activeElement)) close();
            },
          });
          element.focus({ preventScroll: true });
        });
      }}
      tabindex="-1"
      class="version-history flex min-h-0 flex-col border-l border-line-subtle bg-panel"
      aria-label={props.label}
      aria-busy={props.loading ? "true" : "false"}
    >
      <header class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <h3 class="m-0 text-sm font-medium">{t("tickets.history")}</h3>
        <button
          type="button"
          class="icon-button"
          aria-label={t("tickets.closeHistoryAria")}
          title={t("tickets.closeHistoryAria")}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <div class="version-history-list min-h-0 overflow-auto p-2">
        <For each={props.versions}>
          {(version) => (
            <button
              type="button"
              class="version-history-item grid w-full gap-1 rounded-sm px-3 py-2 text-left text-xs text-ink-muted hover:bg-accent aria-pressed:bg-accent"
              aria-pressed={props.selectedID === version.id ? "true" : "false"}
              onClick={() => props.onSelect(version.id)}
            >
              <strong class="font-medium text-ink">{version.label}</strong>
              <span>{version.state}</span>
              <small>{version.author ?? t("tickets.authorUnavailable")}</small>
              <time datetime={version.createdAt}>
                {version.createdAt
                  ? formatDateTime(version.createdAt)
                  : t("tickets.dateUnavailable")}
              </time>
            </button>
          )}
        </For>
      </div>
    </aside>
  );
}
