import { createMemo, createSignal, For, lazy, Show } from "solid-js";
import { workspacePresence } from "#domain/interface";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { PaneBoundary } from "../../app/ui/feedback";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import { AttachedRuntimeFrame, type RuntimeReviewContext } from "./runtime-workspace-preview";
import {
  boundedCause,
  previewStatus,
  restoreUnknownDetail,
  restoreUnknownHeadline,
  retryableMainPreview,
  runtimeReconnecting,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";

const VncStage = lazy(() => import("../review/vnc-stage").then((m) => ({ default: m.VncStage })));

const STARTING_STATES = new Set(["create-intended", "starting", "pausing", "paused", "resuming"]);

const plainFailure = (failure: string | undefined) =>
  failure === undefined ? undefined : plainErrorMessage(failure);

function isStartingPreview(attempt: RuntimeAttempt | undefined): boolean {
  return STARTING_STATES.has(attempt?.state ?? "") && !attempt?.computeWait;
}

function runtimeTabStatus(params: {
  attempt: RuntimeAttempt | undefined;
  app: AppPreview | undefined;
  reconnecting: boolean;
  waited: number;
  pending: boolean;
}): string {
  const { attempt, app, reconnecting, waited, pending } = params;
  if (attempt?.state === "resuming" && attempt.failure) return restoreUnknownHeadline;
  if (reconnecting) return t("workspace.runtimeReconnecting");
  if (attempt?.state === "cleanup-failed") return t("workspace.runtimeCleanupFailed");
  if (attempt?.runtimeKind === "staging" && attempt.state === "failed") {
    return t("workspace.runtimeMainPreviewFailed");
  }
  if (attempt?.computeWait) return t("workspace.runtimeWaitingForWorkspace");
  if (attempt && isStartingPreview(attempt)) {
    return previewStatus({ attempt, app, waited, phase: "loading" }).headline;
  }
  if (attempt) return workspacePresence({ runtimeState: attempt.state });
  if (pending) return t("workspace.runtimeOpeningWorkspace");
  return t("workspace.runtimeStartingPreview");
}

function runtimeTabLoadingDetail(
  attempt: RuntimeAttempt | undefined,
  waited: number,
): string | undefined {
  if (attempt?.state === "resuming" && attempt.failure) return restoreUnknownDetail;
  if (!isStartingPreview(attempt) || waited < 5_000) return undefined;
  const elapsed = waitLabel(waited);
  return attempt?.state === "starting" || attempt?.state === "create-intended"
    ? t("workspace.runtimeStartingFor", { elapsed })
    : t("workspace.runtimeResumingFor", { elapsed });
}

function runtimeTabFailure(
  attempt: RuntimeAttempt | undefined,
  tab: WorkspaceTab,
  reconnecting: boolean,
): string | undefined {
  if (reconnecting) return undefined;
  if (attempt?.state === "resuming" && attempt.failure) return boundedCause(attempt.failure);
  return plainFailure(attempt?.failure ?? tab.preparationFailure);
}

function RuntimeWorkspaceTabItem(props: {
  tab: WorkspaceTab;
  projectID: string;
  activeTabID: string | undefined;
  prewarm?: boolean | undefined;
  attempts: readonly RuntimeAttempt[];
  previews: readonly AppPreview[];
  pending: boolean;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: ((changeID: string) => void) | undefined;
  onRetryMainPreview?: ((tab: WorkspaceTab) => Promise<void>) | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const active = () => props.activeTabID === props.tab.id;
  const attempt = () =>
    props.attempts.find(
      (candidate) =>
        candidate.id === props.tab.attemptID && candidate.projectId === props.projectID,
    );
  const url = createMemo<string | undefined>((attachedURL) =>
    runtimeWorkspaceURL(
      props.tab,
      props.projectID,
      props.attempts,
      attachedURL,
      props.previews,
      active(),
      Boolean(props.prewarm),
    ),
  );
  const app = () =>
    props.previews.find(
      (preview) =>
        preview.attemptID === props.tab.attemptID &&
        preview.projectID === props.projectID &&
        preview.channel === props.tab.appChannel,
    );
  const reconnecting = () => runtimeReconnecting(attempt());
  const waited = createWaitElapsed(() =>
    !url() && !reconnecting() ? (attempt()?.state ?? "pending") : undefined,
  );
  const review = createMemo<RuntimeReviewContext | undefined>(() => {
    const changeID = attempt()?.changeId;
    if (!changeID) return undefined;
    return {
      projectID: props.projectID,
      changeID,
      userID: props.userID,
      canDevelop: props.canDevelop,
      onOpenTicket: props.onOpenTicket ? () => props.onOpenTicket?.(changeID) : undefined,
    };
  });

  const prewarmingHidden = () => !active() && Boolean(props.prewarm && url());

  return (
    <div
      class={`runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1 ${
        prewarmingHidden() ? "pointer-events-none invisible absolute inset-0 -z-10 opacity-0" : ""
      }`}
      aria-hidden={!active() ? "true" : undefined}
      hidden={!active() && !prewarmingHidden()}
      inert={!active()}
    >
      <RuntimeWorkspace
        title={t("desktop.preview")}
        attemptID={props.tab.attemptID}
        appChannel={props.tab.appChannel}
        url={url()}
        reconnecting={reconnecting()}
        loadingLabel={runtimeTabStatus({
          attempt: attempt(),
          app: app(),
          reconnecting: reconnecting(),
          waited: waited(),
          pending: props.pending,
        })}
        loadingDetail={runtimeTabLoadingDetail(attempt(), waited())}
        attempt={attempt()}
        app={app()}
        failure={runtimeTabFailure(attempt(), props.tab, reconnecting())}
        onRetry={
          props.onRetryMainPreview && retryableMainPreview(attempt(), props.projectID)
            ? () => props.onRetryMainPreview?.(props.tab) ?? Promise.resolve()
            : undefined
        }
        active={active()}
        review={review()}
        onViewLogsInIDE={props.onViewLogsInIDE}
      />
    </div>
  );
}

export function RuntimeWorkspaceTabs(props: {
  projectID: string;
  tabs: readonly WorkspaceTab[];
  activeTabID: string | undefined;
  prewarm?: boolean | undefined;
  attempts: readonly RuntimeAttempt[];
  previews: readonly AppPreview[];
  pending: boolean;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?(changeID: string): void;
  onRetryMainPreview?: ((tab: WorkspaceTab) => Promise<void>) | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const runtimeTabs = () => props.tabs.filter((tab) => tab.view === "preview");
  return (
    <For
      each={runtimeTabs()}
      keyed={(tab) => `${props.projectID}:${tab.id}:${tab.attemptID ?? "pending"}`}
      fallback={
        <div class="runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1">
          <div class="runtime-workspace runtime-workspace-empty relative flex-1" role="status">
            <p>
              {props.pending
                ? t("workspace.runtimeOpeningPreview")
                : t("workspace.runtimeNoPreview")}
            </p>
          </div>
        </div>
      }
    >
      {(tab) => (
        <RuntimeWorkspaceTabItem
          tab={tab()}
          projectID={props.projectID}
          activeTabID={props.activeTabID}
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
    </For>
  );
}

function RuntimeWorkspace(props: {
  title: string;
  attemptID?: string | undefined;
  appChannel?: string | undefined;
  url?: string | undefined;
  loadingLabel: string;
  loadingDetail?: string | undefined;
  attempt?: Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> | undefined;
  app?: AppPreview | undefined;
  failure?: string | null | undefined;
  onRetry?: (() => Promise<void>) | undefined;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?: RuntimeReviewContext | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
}) {
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");
  const [standaloneDesktop, setStandaloneDesktop] = createSignal(false);
  let autoRetries = 0;
  let lastAttemptKey: string | undefined;

  async function retry() {
    if (retrying() || !props.onRetry) return;
    setRetrying(true);
    setRetryError("");
    try {
      await props.onRetry();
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

  createChangeEffect(
    () => [props.url, props.attemptID, Boolean(props.onRetry), retrying(), props.active] as const,
    ([url, attemptID, hasRetry, isRetrying, active]) => {
      if (url) {
        autoRetries = 0;
        setRetryError("");
        return;
      }
      if (attemptID !== lastAttemptKey) {
        lastAttemptKey = attemptID;
        autoRetries = 0;
        setRetryError("");
      }
      if (active === false || !hasRetry || isRetrying || autoRetries >= 3) return;
      const delay = [1_500, 4_000, 10_000][autoRetries] ?? 10_000;
      autoRetries++;
      const timer = setTimeout(() => void retry(), delay);
      return () => clearTimeout(timer);
    },
  );

  return (
    <div class="runtime-workspace relative flex-1">
      <Show
        when={props.url}
        fallback={
          <Show
            when={standaloneDesktop() && props.attemptID && props.attempt?.state === "ready"}
            fallback={
              <div class="empty-workspace runtime-start-state" role="status">
                <p>{retrying() ? t("workspace.runtimeStartingMainPreview") : props.loadingLabel}</p>
                <Show when={props.loadingDetail}>
                  {(detail) => <p aria-live="off">{detail()}</p>}
                </Show>
                <Show when={props.failure}>{(failure) => <p role="note">{failure()}</p>}</Show>
                <Show when={retryError()}>{(error) => <p role="alert">{error()}</p>}</Show>
                <Show when={props.attemptID && props.attempt?.state === "ready"}>
                  <Button class="quiet-button" onClick={() => setStandaloneDesktop(true)}>
                    {t("workspace.runtimeOpenRemoteDesktop")}
                  </Button>
                </Show>
                <Show when={props.onRetry && (props.failure || retryError())}>
                  <Button
                    class="quiet-button"
                    disabled={retrying()}
                    onClick={() => {
                      autoRetries = 0;
                      void retry();
                    }}
                  >
                    {t("common.retry")}
                  </Button>
                </Show>
              </div>
            }
          >
            <PaneBoundary>
              <VncStage
                url={`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/runtime/${encodeURIComponent(props.attemptID ?? "")}/desktop/vnc`}
                mode="preview"
                active={props.active !== false}
              />
            </PaneBoundary>
          </Show>
        }
      >
        {(url) => (
          <AttachedRuntimeFrame
            title={props.title}
            attemptID={props.attemptID}
            appChannel={props.appChannel}
            attempt={props.attempt}
            app={props.app}
            url={url()}
            reconnecting={Boolean(props.reconnecting)}
            review={props.review}
            active={props.active}
            onViewLogsInIDE={props.onViewLogsInIDE}
          />
        )}
      </Show>
    </div>
  );
}
