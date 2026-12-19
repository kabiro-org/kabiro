import RFB from "@novnc/novnc";
import { createSignal, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";

export type VncConnectionState = "connecting" | "connected" | "disconnected" | "failed";

type VncStageState =
  | { readonly status: "connecting"; readonly coldStarting: boolean }
  | { readonly status: "connected" }
  | { readonly status: "disconnected" }
  | { readonly status: "failed"; readonly reason: "unavailable" | "ended" };

/**
 * Lean, opinionated interactive VNC desktop preview powered by @novnc/novnc.
 * Dynamically resizes the remote Xvnc display to match the pane edge-to-edge.
 */
export function VncStage(props: {
  url: string;
  active?: boolean | undefined;
  connectAttempt?: number | undefined;
  onStatusChange?: ((status: VncConnectionState) => void) | undefined;
  onRegisterCapture?: ((capture: (() => Promise<void>) | undefined) => void) | undefined;
  onCaptureFrame?: ((frame: Blob) => void) | undefined;
  onError?: ((message: string) => void) | undefined;
}) {
  const [stage, setStage] = createSignal<VncStageState>({
    status: "connecting",
    coldStarting: false,
  });
  const [localAttempt, setLocalAttempt] = createSignal(0);
  const [container, setContainer] = createSignal<HTMLElement>();
  let rfb: RFB | undefined;

  const effectiveAttempt = () => (props.connectAttempt ?? 0) + localAttempt();
  const transition = (next: VncStageState) => {
    setStage(next);
    props.onStatusChange?.(next.status);
  };
  const coldStarting = () => {
    const current = stage();
    return current.status === "connecting" && current.coldStarting;
  };
  const disconnectMessage = () => {
    const current = stage();
    if (current.status === "failed") {
      return current.reason === "unavailable"
        ? t("workspace.vncConnectionUnavailable")
        : t("workspace.vncConnectionEnded");
    }
    return t("workspace.vncDisconnected");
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
      host: container(),
    }),
    ({ url, active, host }) => {
      disconnectCurrent();
      if (!active || !url || !host) {
        transition({ status: "disconnected" });
        return;
      }

      transition({ status: "connecting", coldStarting: false });
      const coldTimer =
        typeof setTimeout === "function"
          ? setTimeout(
              () =>
                setStage((prev) =>
                  prev.status === "connecting"
                    ? { status: "connecting", coldStarting: true }
                    : prev,
                ),
              1_500,
            )
          : undefined;

      let instance: RFB;
      try {
        instance = new RFB(host, url, { shared: true });
      } catch {
        clearTimeout(coldTimer);
        transition({ status: "failed", reason: "unavailable" });
        return;
      }

      instance.viewOnly = false;
      instance.focusOnClick = true;
      instance.scaleViewport = true;
      instance.clipViewport = false;
      instance.resizeSession = true;
      instance.showDotCursor = true;
      instance.background = "transparent";
      instance.qualityLevel = 5;
      instance.compressionLevel = 1;

      let everConnected = false;
      const onConnect = () => {
        everConnected = true;
        clearTimeout(coldTimer);
        transition({ status: "connected" });
      };
      const onDisconnect = (event: Event) => {
        clearTimeout(coldTimer);
        const detail = (event as CustomEvent<{ clean?: boolean }>).detail;
        transition(
          detail?.clean
            ? { status: "disconnected" }
            : { status: "failed", reason: everConnected ? "ended" : "unavailable" },
        );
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

  onSettled(() => {
    const capture = async () => {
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
    props.onRegisterCapture?.(capture);
    return () => {
      props.onRegisterCapture?.(undefined);
    };
  });

  return (
    <div
      class="vnc-stage relative flex flex-col w-full min-w-0 overflow-hidden bg-surface h-full min-h-[22rem]"
      data-vnc-status={stage().status}
    >
      <section
        ref={(el) => setContainer(el)}
        class="vnc-canvas-host absolute inset-0 w-full h-full [&_canvas]:outline-none [&_div]:!bg-transparent"
        aria-label={t("workspace.vncInteractiveDesktopAria")}
      />

      <Show when={stage().status !== "connected"}>
        <div class="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-3 p-6 text-center bg-panel/90 backdrop-blur-sm font-sans">
          <Show
            when={stage().status === "connecting"}
            fallback={
              <>
                <p class="m-0 text-sm font-medium text-ink">{disconnectMessage()}</p>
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
