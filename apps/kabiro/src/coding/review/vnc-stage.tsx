import RFB from "@novnc/novnc";
import { createSignal, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";

export type VncConnectionState = "connecting" | "connected" | "disconnected" | "failed";

/**
 * Lean, opinionated VNC surface powered by @novnc/novnc.
 * - Preview mode dynamically resizes the remote Xvnc display to match the pane
 *   edge-to-edge (no black letterboxing bars, no Fit/1:1 clutter).
 * - QA-live mode stays strictly read-only (also enforced server-side per RFC 6143)
 *   and scales the fixed 1280x720 recording canvas cleanly.
 */
export function VncStage(props: {
  url: string;
  mode: "qa-live" | "preview";
  active?: boolean | undefined;
  fullscreen?: boolean | undefined;
  activeScenarioTitle?: string | undefined;
  connectAttempt?: number | undefined;
  onStatusChange?: ((status: VncConnectionState) => void) | undefined;
  onRegisterCapture?: ((capture: () => Promise<void>) => void) | undefined;
  onCaptureFrame?: ((frame: Blob) => void) | undefined;
  onError?: ((message: string) => void) | undefined;
}) {
  const [status, setStatus] = createSignal<VncConnectionState>("connecting");
  const [coldStarting, setColdStarting] = createSignal(false);
  const [localAttempt, setLocalAttempt] = createSignal(0);
  const [disconnectReason, setDisconnectReason] = createSignal<"unavailable" | "ended">();
  const [container, setContainer] = createSignal<HTMLElement>();
  let rfb: RFB | undefined;

  const isReadOnly = () => props.mode === "qa-live";
  const effectiveAttempt = () => (props.connectAttempt ?? 0) + localAttempt();
  const setStageStatus = (next: VncConnectionState) => {
    setStatus(next);
    props.onStatusChange?.(next);
  };

  const disconnectCurrent = () => {
    const current = rfb;
    rfb = undefined;
    if (!current) return;
    try {
      current.disconnect();
    } catch {
      // Ignore already-closed RFB teardown.
    }
  };

  createChangeEffect(
    () => ({
      url: props.url,
      active: props.active !== false,
      attempt: effectiveAttempt(),
      readOnly: isReadOnly(),
      host: container(),
    }),
    ({ url, active, readOnly, host }) => {
      disconnectCurrent();
      if (!active || !url || !host) {
        setStageStatus("disconnected");
        return;
      }

      setStageStatus("connecting");
      setColdStarting(false);
      setDisconnectReason(undefined);
      const coldTimer =
        !readOnly && typeof setTimeout === "function"
          ? setTimeout(() => setColdStarting(true), 1_500)
          : undefined;

      let instance: RFB;
      try {
        instance = new RFB(host, url, { shared: true });
      } catch {
        clearTimeout(coldTimer);
        setStageStatus("failed");
        setDisconnectReason("unavailable");
        return;
      }

      instance.viewOnly = readOnly;
      instance.focusOnClick = !readOnly;
      instance.scaleViewport = true;
      instance.clipViewport = false;
      instance.resizeSession = !readOnly;
      instance.showDotCursor = !readOnly;
      instance.background = "transparent";
      instance.qualityLevel = 5;
      instance.compressionLevel = 1;

      const onConnect = () => {
        clearTimeout(coldTimer);
        setColdStarting(false);
        setStageStatus("connected");
        setDisconnectReason(undefined);
      };
      const onDisconnect = (event: Event) => {
        clearTimeout(coldTimer);
        setColdStarting(false);
        const detail = (event as CustomEvent<{ clean?: boolean }>).detail;
        setStageStatus(detail?.clean ? "disconnected" : "failed");
        if (!detail?.clean) setDisconnectReason("ended");
      };
      instance.addEventListener("connect", onConnect);
      instance.addEventListener("disconnect", onDisconnect);
      rfb = instance;

      return () => {
        clearTimeout(coldTimer);
        instance.removeEventListener("connect", onConnect);
        instance.removeEventListener("disconnect", onDisconnect);
        if (rfb === instance) disconnectCurrent();
      };
    },
  );
  onCleanup(disconnectCurrent);

  props.onRegisterCapture?.(async () => {
    const canvas = container()?.querySelector("canvas");
    if (!canvas?.width || !canvas.height) {
      props.onError?.(t("workspace.vncFrameUnavailable"));
      return;
    }
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.88),
    );
    if (!blob) {
      props.onError?.(t("workspace.vncFrameUnavailable"));
      return;
    }
    props.onCaptureFrame?.(blob);
  });

  return (
    <div
      class={`vnc-stage relative flex flex-col w-full min-w-0 overflow-hidden bg-surface ${
        props.mode === "preview"
          ? "h-full min-h-[22rem]"
          : "aspect-video max-h-[min(64vh,36rem)] rounded-md border border-line-subtle bg-panel group-[.is-fullscreen]/stage:aspect-auto group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:max-h-none group-[.is-fullscreen]/stage:rounded-none group-[.is-fullscreen]/stage:border-0"
      }`}
      data-vnc-mode={props.mode}
      data-vnc-status={status()}
    >
      <section
        ref={(el) => setContainer(el)}
        class="vnc-canvas-host absolute inset-0 w-full h-full [&_canvas]:outline-none [&_div]:!bg-transparent"
        aria-label={
          isReadOnly() ? t("workspace.vncLiveQaAria") : t("workspace.vncInteractiveDesktopAria")
        }
      />

      <Show when={props.mode === "qa-live"}>
        <div class="pointer-events-none absolute start-3 top-3 z-[4] flex items-center gap-2 px-2.5 py-1 rounded-full bg-popover/90 backdrop-blur-sm border border-line-subtle text-ink font-sans text-xs font-medium shadow-card">
          <span
            class={`inline-block size-2 rounded-full ${
              status() === "connected" ? "bg-emerald-500 animate-pulse" : "bg-amber-500"
            }`}
            aria-hidden="true"
          />
          <span>{t("workspace.vncLiveQaBadge")}</span>
          <span class="text-ink-muted font-normal">{t("workspace.vncReadOnlyTag")}</span>
        </div>
        <Show when={props.fullscreen && props.activeScenarioTitle}>
          {(title) => (
            <div class="pointer-events-none absolute start-3 bottom-3 z-[4] max-w-[calc(100%-6rem)] px-2.5 py-1 rounded bg-popover/90 backdrop-blur-sm border border-line-subtle text-ink font-sans text-xs truncate shadow-card">
              {title()}
            </div>
          )}
        </Show>
      </Show>

      <Show when={status() !== "connected"}>
        <div class="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-3 p-6 text-center bg-panel/90 backdrop-blur-sm font-sans">
          <Show
            when={status() === "connecting"}
            fallback={
              <>
                <p class="m-0 text-sm font-medium text-ink">
                  {disconnectReason() === "unavailable"
                    ? t("workspace.vncConnectionUnavailable")
                    : disconnectReason() === "ended"
                      ? t("workspace.vncConnectionEnded")
                      : t("workspace.vncDisconnected")}
                </p>
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() => setLocalAttempt((n) => n + 1)}
                >
                  {t("workspace.vncReconnect")}
                </button>
              </>
            }
          >
            <span
              class="inline-block size-5 rounded-full border-2 border-line-strong border-t-ink animate-spin"
              aria-hidden="true"
            />
            <p class="m-0 text-xs text-ink-muted">
              {coldStarting() ? t("workspace.vncStartingDesktop") : t("workspace.vncConnecting")}
            </p>
          </Show>
        </div>
      </Show>
    </div>
  );
}
