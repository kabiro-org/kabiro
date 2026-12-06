import { Show } from "solid-js";
import { t } from "./i18n/client";
import { appProcessCause, appResponseNotice, previewStatus } from "./preview-status";
import { ReviewPanel } from "./review/panel";
import { type VncConnectionState, VncStage } from "./review/vnc-stage";
import type { AppPreview, RuntimeAttempt } from "./runtime/contracts";
import { waitLabel } from "./wait-elapsed";

export type FrameState =
  | { kind: "loading"; delayed: boolean; reloadGeneration: number }
  | { kind: "loaded"; appStatus?: number | undefined; reloadGeneration: number }
  | { kind: "failed"; retryable: boolean; documentFailed: boolean; reloadGeneration: number };

export interface RuntimeReviewContext {
  projectID?: string | undefined;
  changeID: string;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: (() => void) | undefined;
}

export interface VncCapturePayload {
  id: string;
  frame: Blob;
  context: { source: "preview"; attemptId: string; representation: "original" };
  page: string;
}

export function RuntimeVncOverlay(props: {
  attemptID: string;
  url: string;
  routePath: string;
  active: boolean;
  connectAttempt: number;
  review?: RuntimeReviewContext | undefined;
  capture: VncCapturePayload | undefined;
  onStatusChange: (status: VncConnectionState) => void;
  onRegisterCapture: (captureFn: () => Promise<void>) => void;
  onCapture: (payload: VncCapturePayload) => void;
  onClearCapture: () => void;
}) {
  return (
    <div class="relative flex-1 min-w-0 min-h-0 w-full h-full">
      <VncStage
        url={props.url}
        mode="preview"
        active={props.active}
        connectAttempt={props.connectAttempt}
        onStatusChange={props.onStatusChange}
        onRegisterCapture={props.onRegisterCapture}
        onCaptureFrame={(frame) => {
          props.onCapture({
            id: crypto.randomUUID(),
            frame,
            context: {
              source: "preview",
              attemptId: props.attemptID,
              representation: "original",
            },
            page: `Remote Desktop · ${props.routePath}`,
          });
        }}
      />
      <Show when={props.review && props.capture}>
        {(capture) => (
          <section
            class="preview-comment-popover absolute end-4 bottom-4 z-20 w-80 max-w-[calc(100%-var(--space-6))] max-h-[calc(100%-5rem)] overflow-auto rounded-md bg-popover shadow-float"
            aria-label={t("workspace.previewFeedbackAria")}
          >
            <ReviewPanel
              projectID={props.review?.projectID}
              changeID={props.review?.changeID ?? ""}
              userID={props.review?.userID ?? ""}
              canDevelop={props.review?.canDevelop ?? false}
              capture={capture()}
              active={props.active}
              compact
              viewID={`${props.attemptID}:desktop-vnc`}
              onCaptureCleared={props.onClearCapture}
              onClose={props.onClearCapture}
            />
          </section>
        )}
      </Show>
    </div>
  );
}

export function RuntimeFrameStatusOverlay(props: {
  frameState: FrameState;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  appStatus: number | undefined;
  waited: number;
  reconnecting: boolean;
  restoreUnknown: boolean;
  overlayMounted: boolean;
  overlayActive: boolean;
  appChannel?: string | undefined;
  onReload: () => void;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const isDelayed = () => props.frameState.kind === "loading" && props.frameState.delayed;
  const isRetryable = () => props.frameState.kind === "failed" && props.frameState.retryable;
  const status = () =>
    previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited: isDelayed() ? Math.max(props.waited, 30_000) : Math.min(props.waited, 29_999),
      phase: props.frameState.kind === "failed" ? "failed" : "loading",
      unreachable: isRetryable(),
    });

  return (
    <>
      <Show
        when={
          props.frameState.kind === "loaded"
            ? appResponseNotice(props.appStatus, props.app)
            : undefined
        }
      >
        {(notice) => (
          <div
            class="runtime-app-notice absolute end-3 bottom-3 flex items-center gap-2.5 px-3 py-2 rounded-xs bg-document-popover text-ink-muted text-sm max-w-[calc(100%-var(--space-6))]"
            role="status"
          >
            <span>{notice()}</span>
            <Show when={props.onViewLogsInIDE}>
              <button
                type="button"
                class="quiet-button flex-none text-xs"
                onClick={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
              >
                {t("workspace.runtimeViewLogs")}
              </button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.overlayMounted}>
        <div
          class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
          data-settled={!props.overlayActive ? "true" : undefined}
          aria-hidden={!props.overlayActive ? "true" : undefined}
          role="status"
          aria-label={t("workspace.runtimePreviewConnectionAria")}
        >
          <Show when={!props.reconnecting} fallback={<p>{t("workspace.runtimeReconnecting")}</p>}>
            <p>
              {props.frameState.kind === "failed" &&
              isRetryable() &&
              !appProcessCause(props.app?.process)
                ? t("workspace.runtimePreviewUnreachable")
                : status().headline}
            </p>
            <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
            <Show
              when={props.frameState.kind === "failed" || isDelayed() ? status().detail : undefined}
            >
              {(detail) => <p>{detail()}</p>}
            </Show>
            <Show when={props.waited >= 5_000}>
              <p aria-live="off">
                {props.frameState.kind === "failed"
                  ? t("workspace.runtimeTryingFor", { elapsed: waitLabel(props.waited) })
                  : t("workspace.runtimeWaitingFor", { elapsed: waitLabel(props.waited) })}
              </p>
            </Show>
          </Show>
          <Show
            when={
              !props.reconnecting &&
              (props.frameState.kind === "failed" || isDelayed()) &&
              (!props.restoreUnknown || props.onViewLogsInIDE)
            }
          >
            <div class="flex flex-wrap items-center gap-2">
              <Show when={!props.restoreUnknown}>
                <button
                  type="button"
                  class={props.frameState.kind === "failed" ? "primary-button" : "quiet-button"}
                  onClick={props.onReload}
                >
                  {t("workspace.runtimeReloadView")}
                </button>
              </Show>
              <Show when={props.onViewLogsInIDE}>
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() => props.onViewLogsInIDE?.(props.appChannel ?? "app")}
                >
                  {t("workspace.runtimeViewLogsInIde")}
                </button>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </>
  );
}
