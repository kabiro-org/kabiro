import type { JSX } from "@solidjs/web";
import { t } from "../i18n/client";
import { IconBox, type IconName } from "../ui/icon";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";

export const WindowHeader = (p: {
  icon?: IconName | undefined;
  title: string;
  context?: JSX.Element;
  center?: JSX.Element;
  actions?: JSX.Element;
  hasActions?: boolean | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
}) => (
  <WindowChromeBar
    start={
      <>
        {p.icon && (
          <IconBox
            name={p.icon}
            class="desktop-pane-icon size-4 text-ink-muted [&_svg]:size-[15px]"
          />
        )}
        <div class="desktop-pane-title-group flex min-w-0 items-baseline gap-2">
          <strong
            class="desktop-pane-title min-w-0 truncate text-sm font-semibold text-ink"
            title={p.title}
          >
            {p.title}
          </strong>
        </div>
        {p.context && (
          <>
            <span class="flex-none text-xs text-ink-faint/60 select-none" aria-hidden="true">
              /
            </span>
            {p.context}
          </>
        )}
      </>
    }
    center={p.center}
    actions={p.actions}
    windowControls={
      <WindowControlCluster
        hasActions={p.hasActions ?? Boolean(p.actions)}
        onClose={p.onClose}
        closeLabel={p.closeLabel ?? t("desktop.closeTarget", { title: p.title })}
      />
    }
  />
);
