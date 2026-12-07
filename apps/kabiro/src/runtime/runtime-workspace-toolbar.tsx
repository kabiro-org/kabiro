import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { VncConnectionState } from "../review/vnc-stage";
import { Input } from "../ui/input";

export type PreviewViewport = "desktop" | "tablet" | "mobile";
export type PreviewSurface = "browser" | "desktop";

function vncStatusDotClass(status: VncConnectionState): string {
  if (status === "connected") return "bg-emerald-500";
  if (status === "connecting") return "bg-amber-500 animate-pulse";
  return "bg-ink-faint";
}

function vncStatusLabel(status: VncConnectionState): string {
  if (status === "connected") return t("workspace.vncInteractiveConnected");
  if (status === "connecting") return t("workspace.vncConnecting");
  return t("workspace.vncDisconnected");
}

function ViewportToggleGroup(props: {
  viewport: PreviewViewport;
  onChange: (viewport: PreviewViewport) => void;
}) {
  const buttonClass = (active: boolean) =>
    `inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors ${
      active
        ? "bg-segment-active text-ink shadow-segment-active"
        : "bg-transparent text-ink-muted hover:text-ink"
    }`;

  return (
    <fieldset
      class="m-0 flex flex-none items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] p-0.5"
      aria-label={t("workspace.runtimeViewportSizeAria")}
    >
      <button
        type="button"
        class={buttonClass(props.viewport === "desktop")}
        aria-label={t("workspace.runtimeViewportDesktopAria")}
        aria-pressed={props.viewport === "desktop" ? "true" : "false"}
        title={t("workspace.runtimeViewportDesktopTitle")}
        onClick={() => props.onChange("desktop")}
      >
        <svg
          viewBox="0 0 16 16"
          class="size-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          aria-hidden="true"
        >
          <rect x="2" y="2.5" width="12" height="8.5" rx="1.2" />
          <path d="M5.5 13.5h5M8 11v2.5" stroke-linecap="round" />
        </svg>
      </button>
      <button
        type="button"
        class={buttonClass(props.viewport === "tablet")}
        aria-label={t("workspace.runtimeViewportTabletAria")}
        aria-pressed={props.viewport === "tablet" ? "true" : "false"}
        title={t("workspace.runtimeViewportTabletTitle")}
        onClick={() => props.onChange("tablet")}
      >
        <svg
          viewBox="0 0 16 16"
          class="size-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          aria-hidden="true"
        >
          <rect x="3.2" y="2" width="9.6" height="12" rx="1.4" />
          <circle cx="8" cy="11.8" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      </button>
      <button
        type="button"
        class={buttonClass(props.viewport === "mobile")}
        aria-label={t("workspace.runtimeViewportMobileAria")}
        aria-pressed={props.viewport === "mobile" ? "true" : "false"}
        title={t("workspace.runtimeViewportMobileTitle")}
        onClick={() => props.onChange("mobile")}
      >
        <svg
          viewBox="0 0 16 16"
          class="size-3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          aria-hidden="true"
        >
          <rect x="4.5" y="1.8" width="7" height="12.4" rx="1.4" />
          <path d="M7.2 12h1.6" stroke-linecap="round" />
        </svg>
      </button>
    </fieldset>
  );
}

function BrowserPreviewToolbar(props: {
  draftPath: string;
  viewport: PreviewViewport;
  attemptID: string | undefined;
  startingProcess: boolean;
  unhealthyProcess: boolean;
  canViewLogs: boolean;
  onNavigate: (action: "back" | "forward") => void;
  onReload: () => void;
  onSubmitRoute: (event: SubmitEvent) => void;
  onDraftPathChange: (value: string) => void;
  onRouteFocus: () => void;
  onRouteBlur: () => void;
  onRouteEscape: () => void;
  onViewportChange: (viewport: PreviewViewport) => void;
  onViewLogs: () => void;
  onOpenDesktop: () => void;
}) {
  return (
    <>
      <div class="flex flex-none items-center gap-0.5">
        <button
          type="button"
          class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink"
          aria-label={t("common.back")}
          title={t("common.back")}
          onClick={() => props.onNavigate("back")}
        >
          <svg
            viewBox="0 0 16 16"
            class="size-3.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M10 3.5 5.5 8 10 12.5" />
          </svg>
        </button>
        <button
          type="button"
          class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink"
          aria-label={t("workspace.runtimeForward")}
          title={t("workspace.runtimeForward")}
          onClick={() => props.onNavigate("forward")}
        >
          <svg
            viewBox="0 0 16 16"
            class="size-3.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3.5 10.5 8 6 12.5" />
          </svg>
        </button>
        <button
          type="button"
          class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5"
          aria-label={t("workspace.runtimeReloadPreview")}
          title={t("workspace.runtimeReloadPreview")}
          onClick={props.onReload}
        >
          <Icon name="refresh" />
        </button>
      </div>

      <form class="flex min-w-0 flex-1 items-center" onSubmit={props.onSubmitRoute}>
        <Input
          type="text"
          class="h-6 min-h-0 w-full min-w-0 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-input)_78%,transparent)] px-2.5 py-0 font-mono text-[11.5px] text-ink shadow-none outline-none transition-[border-color,background-color] duration-150 focus:border-line-accent focus:bg-input"
          aria-label={t("workspace.runtimePreviewPathAria")}
          value={props.draftPath}
          onFocus={(event) => {
            props.onRouteFocus();
            event.currentTarget.select();
          }}
          onBlur={props.onRouteBlur}
          onValueChange={(value) => props.onDraftPathChange(value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              props.onRouteEscape();
              event.currentTarget.blur();
            }
          }}
        />
      </form>

      <Show when={props.unhealthyProcess && props.canViewLogs}>
        <button
          type="button"
          class={`inline-flex h-6 min-h-0 flex-none items-center gap-1.5 rounded-pill border px-2 py-0 text-[11px] font-medium hover:opacity-90 ${
            props.startingProcess
              ? "border-line-subtle bg-chrome text-ink-muted hover:text-ink"
              : "border-line-danger bg-danger-soft text-danger"
          }`}
          onClick={props.onViewLogs}
          title={t("workspace.runtimeOpenIdeLogsTitle")}
        >
          <span
            class={`size-1.5 rounded-pill ${props.startingProcess ? "bg-ink-faint" : "bg-danger"}`}
            aria-hidden="true"
          />
          <span>
            {props.startingProcess
              ? t("workspace.runtimeStartingShort")
              : t("workspace.runtimeLogsShort")}
          </span>
        </button>
      </Show>

      <ViewportToggleGroup viewport={props.viewport} onChange={props.onViewportChange} />

      <Show when={props.attemptID}>
        <button
          type="button"
          class="inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] px-2 py-0 text-[11px] font-medium text-ink-muted hover:text-ink transition-colors cursor-pointer"
          title={t("workspace.runtimeRemoteDesktopTitle")}
          onClick={props.onOpenDesktop}
        >
          <span>{t("workspace.runtimeRemoteDesktop")}</span>
        </button>
      </Show>
    </>
  );
}

function DesktopPreviewToolbar(props: {
  vncStatus: VncConnectionState;
  hasReview: boolean;
  onOpenBrowser: () => void;
  onCaptureFrame: () => void;
  onReconnect: () => void;
}) {
  return (
    <>
      <button
        type="button"
        class="inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-card px-2 py-0 text-[11px] font-medium text-ink hover:border-line-strong transition-colors cursor-pointer"
        title={t("workspace.runtimeRemoteDesktopTitle")}
        onClick={props.onOpenBrowser}
      >
        <span>{t("workspace.runtimeRemoteDesktopActive")}</span>
      </button>
      <div class="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-ink-muted">
        <span
          class={`inline-block size-2 rounded-full flex-none ${vncStatusDotClass(props.vncStatus)}`}
          aria-hidden="true"
        />
        <span class="truncate">{vncStatusLabel(props.vncStatus)}</span>
      </div>
      <div class="flex flex-none items-center gap-1.5">
        <Show when={props.hasReview}>
          <button
            type="button"
            class="inline-flex h-6 min-h-0 items-center gap-1 px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-40 cursor-pointer [&>svg]:size-3 [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6]"
            disabled={props.vncStatus !== "connected"}
            onClick={props.onCaptureFrame}
          >
            <Icon name="comment" />
            <span>{t("workspace.recordingComment")}</span>
          </button>
        </Show>
        <Show when={props.vncStatus === "disconnected" || props.vncStatus === "failed"}>
          <button
            type="button"
            class="inline-flex h-6 min-h-0 items-center px-2 py-0 rounded-pill border border-line-subtle bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink cursor-pointer"
            onClick={props.onReconnect}
          >
            {t("workspace.vncReconnect")}
          </button>
        </Show>
      </div>
    </>
  );
}

export function RuntimePreviewToolbar(props: {
  surface: PreviewSurface;
  draftPath: string;
  viewport: PreviewViewport;
  attemptID: string | undefined;
  startingProcess: boolean;
  unhealthyProcess: boolean;
  canViewLogs: boolean;
  hasReview: boolean;
  vncStatus: VncConnectionState;
  onNavigate: (action: "back" | "forward") => void;
  onReload: () => void;
  onSubmitRoute: (event: SubmitEvent) => void;
  onDraftPathChange: (value: string) => void;
  onRouteFocus: () => void;
  onRouteBlur: () => void;
  onRouteEscape: () => void;
  onViewportChange: (viewport: PreviewViewport) => void;
  onViewLogs: () => void;
  onOpenDesktop: () => void;
  onOpenBrowser: () => void;
  onCaptureFrame: () => void;
  onReconnectVnc: () => void;
}) {
  return (
    <div
      class="runtime-preview-devbar flex h-[34px] min-h-[34px] flex-none items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_44%,transparent)] px-2"
      role="toolbar"
      aria-label={t("workspace.runtimePreviewNavAria")}
    >
      <Show
        when={props.surface === "desktop"}
        fallback={
          <BrowserPreviewToolbar
            draftPath={props.draftPath}
            viewport={props.viewport}
            attemptID={props.attemptID}
            startingProcess={props.startingProcess}
            unhealthyProcess={props.unhealthyProcess}
            canViewLogs={props.canViewLogs}
            onNavigate={props.onNavigate}
            onReload={props.onReload}
            onSubmitRoute={props.onSubmitRoute}
            onDraftPathChange={props.onDraftPathChange}
            onRouteFocus={props.onRouteFocus}
            onRouteBlur={props.onRouteBlur}
            onRouteEscape={props.onRouteEscape}
            onViewportChange={props.onViewportChange}
            onViewLogs={props.onViewLogs}
            onOpenDesktop={props.onOpenDesktop}
          />
        }
      >
        <DesktopPreviewToolbar
          vncStatus={props.vncStatus}
          hasReview={props.hasReview}
          onOpenBrowser={props.onOpenBrowser}
          onCaptureFrame={props.onCaptureFrame}
          onReconnect={props.onReconnectVnc}
        />
      </Show>
    </div>
  );
}
