import { createMemo, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { plainErrorMessage } from "../../shared/command-error";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import { AttachedRuntimeFrame, type RuntimeReviewContext } from "./runtime-workspace-preview";
import {
  type PreviewPaneTarget,
  previewStatus,
  retryableMainPreview,
  runtimeReconnecting,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";

const STARTING_STATES = new Set(["starting", "paused"]);
const isStartingPreview = (attempt: RuntimeAttempt | undefined) =>
  STARTING_STATES.has(attempt?.state ?? "");

type PreviewPaneProps = {
  projectID: string;
  preview: PreviewPaneTarget | undefined;
  active: boolean;
  prewarm?: boolean | undefined;
  attempts: readonly RuntimeAttempt[];
  previews: readonly AppPreview[];
  pending: boolean;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: ((changeID: string) => void) | undefined;
  onRetryMainPreview?: ((preview: PreviewPaneTarget) => Promise<void>) | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
};

function MountedRuntimePreview(
  props: Omit<PreviewPaneProps, "preview"> & { preview: PreviewPaneTarget },
) {
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");
  const attempt = () =>
    props.attempts.find((c) => c.id === props.preview.attemptID && c.projectId === props.projectID);
  const url = createMemo<string | undefined>((attachedURL) =>
    runtimeWorkspaceURL(
      props.preview,
      props.projectID,
      props.attempts,
      attachedURL,
      props.previews,
      props.active,
      Boolean(props.prewarm),
    ),
  );
  const app = () =>
    props.previews.find(
      (p) =>
        p.attemptID === props.preview.attemptID &&
        p.projectID === props.projectID &&
        p.channel === props.preview.appChannel,
    );
  const reconnecting = () => runtimeReconnecting(attempt());
  const waited = createWaitElapsed(() =>
    !url() && !reconnecting() ? (attempt()?.state ?? "pending") : undefined,
  );
  const review = createMemo<RuntimeReviewContext | undefined>(() => {
    const changeID = attempt()?.changeId;
    return changeID
      ? {
          projectID: props.projectID,
          changeID,
          userID: props.userID,
          canDevelop: props.canDevelop,
          onOpenTicket: props.onOpenTicket ? () => props.onOpenTicket?.(changeID) : undefined,
        }
      : undefined;
  });
  const prewarmingHidden = () => !props.active && Boolean(props.prewarm && url());
  const failure = () => {
    if (reconnecting()) return undefined;
    const raw = attempt()?.failure ?? props.preview.preparationFailure;
    return raw === undefined ? undefined : plainErrorMessage(raw);
  };
  const loadingLabel = () => {
    const a = attempt();
    if (reconnecting()) return t("workspace.runtimeReconnecting");
    if (a?.runtimeKind === "staging" && a.state === "failed")
      return t("workspace.runtimeMainPreviewFailed");
    if (a && isStartingPreview(a))
      return previewStatus({ attempt: a, app: app(), waited: waited(), phase: "loading" }).headline;
    if (a)
      return (
        {
          stopped: "Workspace stopped",
          paused: "Workspace paused",
          failed: "Workspace failed",
          starting: "Workspace starting",
          ready: "Workspace ready",
        }[a.state] ?? "Workspace starts with implementation"
      );
    return t(
      props.pending ? "workspace.runtimeOpeningWorkspace" : "workspace.runtimeStartingPreview",
    );
  };
  const loadingDetail = () =>
    isStartingPreview(attempt()) && waited() >= 5_000
      ? t(
          attempt()?.state === "starting"
            ? "workspace.runtimeStartingFor"
            : "workspace.runtimeResumingFor",
          { elapsed: waitLabel(waited()) },
        )
      : undefined;
  const canRetry = () =>
    Boolean(props.onRetryMainPreview && retryableMainPreview(attempt(), props.projectID));

  async function retry() {
    if (retrying() || !canRetry()) return;
    setRetrying(true);
    setRetryError("");
    try {
      await props.onRetryMainPreview?.(props.preview);
    } catch (cause) {
      setRetryError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.runtimeMainPreviewUnconfirmed"),
      );
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div
      class={[
        "runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1",
        {
          "pointer-events-none invisible absolute inset-0 -z-10 opacity-0": Boolean(
            prewarmingHidden(),
          ),
        },
      ]}
      aria-hidden={!props.active ? "true" : undefined}
      hidden={!props.active && !prewarmingHidden()}
      inert={!props.active}
    >
      <div class="runtime-workspace relative flex-1">
        <Show
          when={url()}
          fallback={
            <div class="empty-workspace runtime-start-state" role="status">
              <p>{retrying() ? t("workspace.runtimeStartingMainPreview") : loadingLabel()}</p>
              <Show when={loadingDetail()}>
                {(d) => (
                  <p class="tabular-nums" aria-live="off">
                    {d()}
                  </p>
                )}
              </Show>
              <Show when={failure()}>{(f) => <p role="note">{f()}</p>}</Show>
              <Show when={retryError()}>{(e) => <p role="alert">{e()}</p>}</Show>
              <Show when={canRetry() && (failure() || retryError())}>
                <Button variant="quiet" disabled={retrying()} onClick={() => void retry()}>
                  {t("common.retry")}
                </Button>
              </Show>
            </div>
          }
        >
          {(frameUrl) => (
            <AttachedRuntimeFrame
              title={t("common.preview")}
              attemptID={props.preview.attemptID}
              appChannel={props.preview.appChannel}
              attempt={attempt()}
              app={app()}
              url={frameUrl()}
              reconnecting={reconnecting()}
              review={review()}
              active={props.active}
              onViewLogsInIDE={props.onViewLogsInIDE}
            />
          )}
        </Show>
      </div>
    </div>
  );
}

export function RuntimePreviewPane(props: PreviewPaneProps) {
  const paneKey = () =>
    props.preview
      ? `${props.projectID}:${props.preview.id ?? "preview"}:${props.preview.attemptID ?? "pending"}`
      : undefined;
  return (
    <Show
      when={paneKey()}
      keyed
      fallback={
        <div class="runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1">
          <div class="runtime-workspace runtime-workspace-empty relative flex-1" role="status">
            <p>
              {t(props.pending ? "workspace.previewOpeningHeadline" : "workspace.runtimeNoPreview")}
            </p>
          </div>
        </div>
      }
    >
      {(_k) => (
        <Show when={props.preview}>
          {(preview) => (
            <MountedRuntimePreview
              preview={preview()}
              projectID={props.projectID}
              active={props.active}
              prewarm={props.prewarm}
              attempts={props.attempts}
              previews={props.previews}
              pending={props.pending}
              userID={props.userID}
              canDevelop={props.canDevelop}
              onOpenTicket={props.onOpenTicket}
              onRetryMainPreview={props.onRetryMainPreview}
              onViewLogsInIDE={props.onViewLogsInIDE}
            />
          )}
        </Show>
      )}
    </Show>
  );
}
