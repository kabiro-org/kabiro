import RFB from "@novnc/novnc";
import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";

export type VncConnectionState = "connecting" | "connected" | "disconnected" | "failed";

export function VncStage(props: {
  url: string;
  mode: "qa-live" | "preview";
  active?: boolean | undefined;
  fullscreen?: boolean | undefined;
  activeScenarioTitle?: string | undefined;
  canComment?: boolean | undefined;
  hideToolbar?: boolean | undefined;
  scaleToFit?: boolean | undefined;
  connectAttempt?: number | undefined;
  onStatusChange?: ((status: VncConnectionState) => void) | undefined;
  onRegisterCapture?: ((capture: () => Promise<void>) => void) | undefined;
  onCaptureFrame?: ((frame: Blob) => void) | undefined;
  onRequestFullscreen?: (() => void) | undefined;
  onError?: ((message: string) => void) | undefined;
}) {
  const [status, setStatus] = createSignal<VncConnectionState>("connecting");
  const [coldStarting, setColdStarting] = createSignal(false);
  const [localScaleToFit, setLocalScaleToFit] = createSignal(true);
  const [localConnectAttempt, setLocalConnectAttempt] = createSignal(0);
  const [disconnectReasonKey, setDisconnectReasonKey] = createSignal<
    "unavailable" | "ended" | undefined
  >(undefined);
  const [container, setContainer] = createSignal<HTMLElement | undefined>(undefined);
  let rfb: RFB | undefined;

  const isReadOnly = () => props.mode === "qa-live";
  const effectiveScaleToFit = () => props.scaleToFit ?? localScaleToFit();
  const effectiveAttempt = () => (props.connectAttempt ?? 0) + localConnectAttempt();
  const updateStatus = (next: VncConnectionState) => {
    setStatus(next);
    props.onStatusChange?.(next);
  };

  const disconnectCurrent = () => {
    if (!rfb) return;
    const current = rfb;
    rfb = undefined;
    try {
      current.disconnect();
    } catch {
      // Ignore already-closed RFB teardown.
    }
  };

  createEffect(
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
        updateStatus("disconnected");
        return;
      }

      updateStatus("connecting");
      setColdStarting(false);
      setDisconnectReasonKey(undefined);
      const coldTimer =
        !readOnly && typeof setTimeout === "function"
          ? setTimeout(() => setColdStarting(true), 1_500)
          : undefined;
      let instance: RFB;
      try {
        instance = new RFB(host, url, { shared: true });
      } catch {
        clearTimeout(coldTimer);
        updateStatus("failed");
        setDisconnectReasonKey("unavailable");
        return;
      }
      const initialFit = untrack(effectiveScaleToFit);
      instance.viewOnly = readOnly;
      instance.focusOnClick = !readOnly;
      instance.scaleViewport = initialFit;
      instance.clipViewport = !initialFit;
      instance.resizeSession = !readOnly;
      instance.showDotCursor = !readOnly;
      instance.background = "#0d1016";
      instance.qualityLevel = 7;
      instance.compressionLevel = 2;

      const onConnect = () => {
        clearTimeout(coldTimer);
        setColdStarting(false);
        updateStatus("connected");
        setDisconnectReasonKey(undefined);
      };
      const onDisconnect = (event: Event) => {
        clearTimeout(coldTimer);
        setColdStarting(false);
        const detail = (event as CustomEvent<{ clean?: boolean }>).detail;
        updateStatus(detail?.clean ? "disconnected" : "failed");
        if (!detail?.clean) {
          setDisconnectReasonKey("ended");
        }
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

  createEffect(effectiveScaleToFit, (fit) => {
    if (!rfb) return;
    rfb.scaleViewport = fit;
    rfb.clipViewport = !fit;
  });

  const captureCanvasFrame = async () => {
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
  };

  props.onRegisterCapture?.(captureCanvasFrame);

  const reconnect = () => setLocalConnectAttempt((n) => n + 1);

  return (
    <div
      class={`vnc-stage relative flex flex-col w-full min-w-0 overflow-hidden bg-[#0d1016] ${
        props.hideToolbar
          ? "border-0 rounded-none shadow-none"
          : "border border-line-subtle rounded-md shadow-card"
      } ${
        props.mode === "preview"
          ? "h-full min-h-[22rem]"
          : "aspect-video max-h-[min(64vh,36rem)] group-[.is-fullscreen]/stage:aspect-auto group-[.is-fullscreen]/stage:flex-auto group-[.is-fullscreen]/stage:max-h-none"
      }`}
      data-vnc-mode={props.mode}
      data-vnc-status={status()}
    >
      <Show when={props.mode === "preview" && !props.hideToolbar}>
        <div class="vnc-toolbar flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/10 bg-[#131722] text-[#d6dde8] font-sans text-xs select-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]">
          <div class="flex items-center gap-2 min-w-0">
            <span
              class={`inline-block size-2 rounded-full flex-none ${
                status() === "connected"
                  ? "bg-emerald-400"
                  : status() === "connecting"
                    ? "bg-amber-400 animate-pulse"
                    : "bg-zinc-500"
              }`}
              aria-hidden="true"
            />
            <span class="font-medium truncate">
              {status() === "connected"
                ? t("workspace.vncInteractiveConnected")
                : status() === "connecting"
                  ? t("workspace.vncConnecting")
                  : t("workspace.vncDisconnected")}
            </span>
          </div>
          <div class="flex items-center gap-1.5 flex-none">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 cursor-pointer text-[11px] font-medium transition-colors"
              aria-pressed={effectiveScaleToFit() ? "true" : "false"}
              onClick={() => setLocalScaleToFit((prev) => !prev)}
            >
              {effectiveScaleToFit() ? t("workspace.vncScaleFit") : t("workspace.vncScaleActual")}
            </button>
            <Show when={props.canComment && props.onCaptureFrame}>
              <button
                type="button"
                class="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 disabled:opacity-40 cursor-pointer text-[11px] font-medium transition-colors [&>svg]:size-3"
                disabled={status() !== "connected"}
                onClick={() => void captureCanvasFrame()}
              >
                <Icon name="comment" />
                <span>{t("workspace.recordingComment")}</span>
              </button>
            </Show>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 cursor-pointer text-[11px] font-medium transition-colors"
              onClick={reconnect}
            >
              {t("workspace.vncReconnect")}
            </button>
            <Show when={props.onRequestFullscreen}>
              <button
                type="button"
                class="inline-flex items-center justify-center size-6 rounded border border-white/12 bg-white/5 text-[#d6dde8] hover:bg-white/12 cursor-pointer transition-colors [&>svg]:size-3.5"
                aria-label={t("workspace.reviewStageFullscreenAria")}
                onClick={() => props.onRequestFullscreen?.()}
              >
                <Icon name="fullscreen" />
              </button>
            </Show>
          </div>
        </div>
      </Show>

      <div class="relative flex-1 min-h-0 w-full overflow-hidden">
        <section
          ref={(el) => setContainer(el)}
          class="vnc-canvas-host absolute inset-0 w-full h-full [&_canvas]:outline-none"
          aria-label={
            isReadOnly() ? t("workspace.vncLiveQaAria") : t("workspace.vncInteractiveDesktopAria")
          }
        />

        <Show when={props.mode === "qa-live"}>
          <div class="pointer-events-none absolute start-3 top-3 z-[4] flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#131722]/90 backdrop-blur-sm border border-white/15 text-[#f0f4f8] font-sans text-xs font-medium shadow-sm">
            <span
              class={`inline-block size-2 rounded-full ${
                status() === "connected" ? "bg-emerald-400 animate-pulse" : "bg-amber-400"
              }`}
              aria-hidden="true"
            />
            <span>{t("workspace.vncLiveQaBadge")}</span>
            <span class="text-white/60 font-normal">{t("workspace.vncReadOnlyTag")}</span>
          </div>
          <Show when={props.fullscreen && props.activeScenarioTitle}>
            {(title) => (
              <div class="pointer-events-none absolute start-3 bottom-3 z-[4] max-w-[calc(100%-6rem)] px-2.5 py-1 rounded bg-[#131722]/90 backdrop-blur-sm border border-white/15 text-[#e6edf3] font-sans text-xs truncate">
                {title()}
              </div>
            )}
          </Show>
        </Show>

        <Show when={status() !== "connected"}>
          <div class="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-3 p-6 text-center bg-[#0d1016]/85 backdrop-blur-[2px] font-sans">
            <Show
              when={status() === "connecting"}
              fallback={
                <>
                  <p class="m-0 text-sm font-medium text-[#e6edf3]">
                    {disconnectReasonKey() === "unavailable"
                      ? t("workspace.vncConnectionUnavailable")
                      : disconnectReasonKey() === "ended"
                        ? t("workspace.vncConnectionEnded")
                        : t("workspace.vncDisconnected")}
                  </p>
                  <button
                    type="button"
                    class="inline-flex items-center justify-center px-3 py-1.5 rounded border border-white/18 bg-white/10 text-[#f0f4f8] text-xs font-medium hover:bg-white/18 cursor-pointer transition-colors"
                    onClick={reconnect}
                  >
                    {t("workspace.vncReconnect")}
                  </button>
                </>
              }
            >
              <span
                class="inline-block size-5 rounded-full border-2 border-white/20 border-t-white/85 animate-spin"
                aria-hidden="true"
              />
              <p class="m-0 text-xs text-[#b8c4d4]">
                {coldStarting() ? t("workspace.vncStartingDesktop") : t("workspace.vncConnecting")}
              </p>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
