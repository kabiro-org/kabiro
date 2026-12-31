import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Loading, onSettled, Show, untrack } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { definePanel } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { parseReviewBridgeMessage } from "../review/panel-state";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import {
  appProcessCause,
  appResponseNotice,
  closedPreviewPort,
  createIframeBridge,
  INITIAL_PREVIEW_FRAME,
  type PreviewFrameEvent,
  type PreviewFrameState,
  type PreviewPaneTarget,
  type PreviewPickedElement,
  parsePreviewBridgeMessage,
  previewStatus,
  reducePreviewFrame,
  resolvePreviewReloadTarget,
  retryableMainPreview,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";

const PreviewReview = definePanel(async () => (await import("../review/preview")).PreviewReview);

type PreviewViewport = "desktop" | "tablet" | "mobile";

export type PreviewPaneProps = {
  projectID: string;
  preview: PreviewPaneTarget | undefined;
  active: boolean;
  prewarm?: boolean | undefined;
  attempts: readonly RuntimeAttempt[];
  previews: readonly AppPreview[];
  previewsLoaded?: boolean | undefined;
  pending: boolean;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: ((changeID: string) => void) | undefined;
  onRetryMainPreview?: ((preview: PreviewPaneTarget) => Promise<void>) | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
  onPickElementForAgent?: ((picked: PreviewPickedElement) => void) | undefined;
};

const VIEWPORT_CLS: Record<PreviewViewport, string> = {
  desktop: "w-full flex-1",
  tablet: "w-[768px] max-w-full rounded-md border border-line-default shadow-card",
  mobile: "w-[390px] max-w-full rounded-md border border-line-default shadow-card",
};
const VIEWPORTS: readonly (readonly [PreviewViewport, IconName, TranslationKey, TranslationKey])[] =
  [
    [
      "desktop",
      "monitor",
      "workspace.runtimeViewportDesktopAria",
      "workspace.runtimeViewportDesktopTitle",
    ],
    [
      "tablet",
      "tablet",
      "workspace.runtimeViewportTabletAria",
      "workspace.runtimeViewportTabletTitle",
    ],
    [
      "mobile",
      "smartphone",
      "workspace.runtimeViewportMobileAria",
      "workspace.runtimeViewportMobileTitle",
    ],
  ];
const TAB_CLS =
  "runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1";
const WORKSPACE_LABELS: Record<string, string> = {
  stopped: "Workspace stopped",
  paused: "Workspace paused",
  failed: "Workspace failed",
  starting: "Workspace starting",
  ready: "Workspace ready",
};

function StatusView(props: {
  class: string;
  ariaLabel?: string | undefined;
  headline: string;
  note?: string | undefined;
  detail?: string | undefined;
  alert?: string | undefined;
  elapsed?: string | undefined;
  actions?: JSX.Element;
}) {
  return (
    <div class={props.class} role="status" aria-label={props.ariaLabel}>
      <p>{props.headline}</p>
      <Show when={props.note}>{(n) => <p role="note">{n()}</p>}</Show>
      <Show when={props.detail}>{(d) => <p>{d()}</p>}</Show>
      <Show when={props.alert}>{(a) => <p role="alert">{a()}</p>}</Show>
      <Show when={props.elapsed}>
        {(e) => (
          <p class="tabular-nums" aria-live="off">
            {e()}
          </p>
        )}
      </Show>
      {props.actions}
    </div>
  );
}

export function RuntimePreviewPane(props: PreviewPaneProps) {
  const [frameState, setFrameState] = createSignal<PreviewFrameState>(INITIAL_PREVIEW_FRAME);
  const [routeDraft, setRouteDraft] = createSignal<string | undefined>();
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");
  const [pickMode, setPickMode] = createSignal<"idle" | "connecting" | "selecting">("idle");
  let pickToken = crypto.randomUUID();
  let pickReadiness: ReturnType<typeof setTimeout> | undefined;

  let frame: HTMLIFrameElement | undefined;
  const dispatchFrame = (event: PreviewFrameEvent) =>
    setFrameState((cur) => reducePreviewFrame(cur, event));

  const workspaceID = () => props.preview?.attemptID;
  const attempt = () =>
    workspaceID()
      ? props.attempts.find((c) => c.id === workspaceID() && c.projectId === props.projectID)
      : undefined;
  const app = () =>
    props.preview
      ? props.previews.find(
          (p) =>
            p.attemptID === workspaceID() &&
            p.projectID === props.projectID &&
            p.channel === props.preview?.appChannel,
        )
      : undefined;
  const closedPort = () =>
    closedPreviewPort(props.preview, props.previews, props.previewsLoaded !== false);
  const url = createMemo<string | undefined>((attachedURL) =>
    props.preview
      ? runtimeWorkspaceURL(
          props.preview,
          props.projectID,
          props.attempts,
          attachedURL,
          props.previews,
          props.active,
          Boolean(props.prewarm),
          props.previewsLoaded !== false,
        )
      : undefined,
  );
  const previewOrigin = createMemo(() =>
    workspaceID()
      ? appRuntimeOrigin(
          location.origin,
          workspaceID() as string,
          props.preview?.appChannel ?? "app",
        )
      : "",
  );
  const bridge = createIframeBridge(
    () => frame,
    () => untrack(previewOrigin),
  );
  const phase = createMemo<"idle" | "starting" | "loading" | "ready" | "failed">(() =>
    !props.preview ? "idle" : !url() ? "starting" : frameState().phase,
  );
  const canPickElement = () =>
    Boolean(
      props.onPickElementForAgent &&
        props.active &&
        phase() === "ready" &&
        frameState().attached &&
        !attempt()?.changeId,
    );
  const stopPicking = (targetOrigin?: string) => {
    clearTimeout(pickReadiness);
    pickReadiness = undefined;
    if (untrack(pickMode) !== "idle")
      bridge.post({ type: "kabiro-review-select", mode: "", token: pickToken }, targetOrigin);
    setPickMode("idle");
  };
  const togglePicking = () => {
    if (pickMode() !== "idle") return stopPicking();
    if (!canPickElement() || document.visibilityState === "hidden") return;
    pickToken = crypto.randomUUID();
    setPickMode("connecting");
    pickReadiness = setTimeout(() => stopPicking(), 3_000);
    bridge.post({ type: "kabiro-review-select", mode: "element", token: pickToken });
    frame?.focus();
  };

  createChangeEffect(canPickElement, (allowed) => {
    if (!allowed) stopPicking();
  });
  createChangeEffect(
    () => frameState().routePath,
    () => stopPicking(),
  );

  createChangeEffect(
    () => `${props.projectID}:${props.preview?.id ?? ""}:${workspaceID() ?? ""}|${url() ?? ""}`,
    () => {
      stopPicking();
      dispatchFrame({ type: "reset" });
      setRouteDraft(undefined);
      setRetrying(false);
      setRetryError("");
      const origin = untrack(previewOrigin);
      return () => stopPicking(origin);
    },
  );

  const waited = createWaitElapsed(() => {
    const p = phase();
    if (p === "idle" || p === "ready" || closedPort() !== undefined) return undefined;
    return p === "starting" ? (attempt()?.state ?? "pending") : `${url()}:${frameState().gen}`;
  });
  const procState = () => app()?.process?.state;
  const frameSrc = () => {
    const u = url();
    return !u || (procState() === "starting" && !frameState().loadedOnce) ? undefined : u;
  };
  const openLogs = () =>
    props.onViewLogsInIDE
      ? () => props.onViewLogsInIDE?.(props.preview?.appChannel ?? "app")
      : undefined;

  const postToFrame = (message: Record<string, unknown>, targetID = workspaceID()) => {
    if (!targetID || !untrack(frameState).attached) return;
    const origin =
      targetID === workspaceID()
        ? untrack(previewOrigin)
        : appRuntimeOrigin(location.origin, targetID, props.preview?.appChannel ?? "app");
    bridge.post(message, origin);
  };
  const notifyUse = (targetID = props.active !== false ? workspaceID() : undefined) =>
    postToFrame({ type: "kabiro-runtime-use" }, targetID);
  const navigateFrame = (action: "back" | "forward" | "goto", path?: string) => {
    stopPicking();
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });
  };

  function reload(resetGen = true) {
    stopPicking();
    const u = untrack(url);
    if (!frame || !u) return;
    const cur = untrack(frameState);
    const forceReauth = resetGen && cur.phase === "failed";
    const target = resolvePreviewReloadTarget({
      accessURL: u,
      previewOrigin: untrack(previewOrigin),
      routePath: cur.routePath,
      attached: cur.attached,
      originRedeemed: cur.originRedeemed,
      forceReauth,
    });
    if (target.kind === "post-reload") {
      postToFrame({ type: "kabiro-preview-navigate", action: "reload" });
      dispatchFrame({ type: "reload", resetGen, forceReauth: false });
      return;
    }
    dispatchFrame({ type: "reload", resetGen, forceReauth });
    frame.src = target.url;
  }

  onSettled(() => {
    const detach = bridge.attach();
    const hidden = () => {
      if (document.visibilityState === "hidden") stopPicking();
    };
    document.addEventListener("visibilitychange", hidden);
    const unsubPicker = bridge.subscribe((data) => {
      if (!data || typeof data !== "object" || !("token" in data) || data.token !== pickToken)
        return;
      if (
        untrack(pickMode) === "idle" ||
        !canPickElement() ||
        document.visibilityState === "hidden"
      )
        return;
      const msg = parseReviewBridgeMessage(data);
      if (!msg) return;
      if (msg.type === "ready") {
        clearTimeout(pickReadiness);
        pickReadiness = undefined;
        setPickMode("selecting");
      } else if (msg.type === "cancel") stopPicking();
      else if (msg.type === "selection" && untrack(pickMode) === "selecting") {
        stopPicking();
        props.onPickElementForAgent?.({
          page: msg.payload.page,
          element: msg.payload.element ?? "",
          selector: msg.payload.selector,
          channel: props.preview?.appChannel,
        });
      }
    });
    const unsub = bridge.subscribe((data) => {
      const parsed = parsePreviewBridgeMessage(data);
      if (!parsed) return;
      if (parsed.kind === "location")
        return dispatchFrame({ type: "bridge-location", path: parsed.path });
      if (parsed.kind === "failed")
        return dispatchFrame({ type: "bridge-failed", retryable: parsed.retryable });
      dispatchFrame({ type: "bridge-ready", status: parsed.status });
      notifyUse();
    });
    return () => {
      stopPicking();
      unsubPicker();
      unsub();
      detach();
      document.removeEventListener("visibilitychange", hidden);
    };
  });

  createChangeEffect(
    () => (props.active !== false ? workspaceID() : undefined),
    (id) => id && notifyUse(id),
  );
  createChangeEffect(
    () => procState() === "running",
    (ready, prev) => {
      if (
        ready &&
        prev === false &&
        props.active !== false &&
        untrack(frameState).phase === "failed"
      )
        reload(false);
    },
  );

  const frameStatus = createMemo(() =>
    previewStatus({
      target: props.preview,
      previews: props.previews,
      previewsLoaded: props.previewsLoaded,
      attempt: attempt(),
      app: app(),
      waited:
        phase() === "loading" && waited() >= 35_000
          ? Math.max(waited(), 30_000)
          : Math.min(waited(), 29_999),
      phase: phase() === "failed" ? "failed" : "loading",
      unreachable: phase() === "failed" && Boolean(frameState().unreachable),
    }),
  );
  const canRetry = () =>
    Boolean(props.onRetryMainPreview && retryableMainPreview(attempt(), props.projectID));

  async function retryMain() {
    const targetPreview = props.preview;
    if (retrying() || !canRetry() || !targetPreview) return;
    const targetKey = `${props.projectID}:${targetPreview.id}:${workspaceID() ?? ""}`;
    const isSameTarget = () =>
      `${props.projectID}:${props.preview?.id ?? ""}:${workspaceID() ?? ""}` === targetKey;
    setRetrying(true);
    setRetryError("");
    try {
      await props.onRetryMainPreview?.(targetPreview);
    } catch (cause) {
      if (isSameTarget())
        setRetryError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("workspace.runtimeMainPreviewUnconfirmed"),
        );
    } finally {
      if (isSameTarget()) setRetrying(false);
    }
  }

  const startHeadline = () => {
    if (closedPort() !== undefined) return frameStatus().headline;
    const a = attempt();
    if (retrying()) return t("workspace.runtimeStartingMainPreview");
    if (a?.runtimeKind === "staging" && a.state === "failed")
      return t("workspace.runtimeMainPreviewFailed");
    if (a?.state === "starting" || a?.state === "paused")
      return previewStatus({ attempt: a, app: app(), waited: waited(), phase: "loading" }).headline;
    if (a) return WORKSPACE_LABELS[a.state] ?? "Workspace starts with implementation";
    return t(
      props.pending ? "workspace.runtimeOpeningWorkspace" : "workspace.runtimeStartingPreview",
    );
  };
  const prewarmHidden = () => !props.active && Boolean(props.prewarm && url());
  const frameInert = () => phase() === "failed" || !frameState().loadedOnce;
  const showActions = () => phase() === "failed" || (phase() === "loading" && waited() >= 4_000);
  const startFailure = () => {
    const raw = attempt()?.failure ?? props.preview?.preparationFailure;
    return raw === undefined ? undefined : plainErrorMessage(raw);
  };
  const startElapsed = () =>
    (attempt()?.state === "starting" || attempt()?.state === "paused") && waited() >= 5_000
      ? t(
          attempt()?.state === "starting"
            ? "workspace.runtimeStartingFor"
            : "workspace.runtimeResumingFor",
          { elapsed: waitLabel(waited()) },
        )
      : undefined;
  const inertHeadline = () =>
    phase() === "failed" && frameState().unreachable && !appProcessCause(app()?.process)
      ? t("workspace.runtimePreviewUnreachable")
      : frameStatus().headline;
  const inertElapsed = () =>
    waited() >= 5_000
      ? t(phase() === "failed" ? "workspace.runtimeTryingFor" : "workspace.runtimeWaitingFor", {
          elapsed: waitLabel(waited()),
        })
      : undefined;

  return (
    <Show
      when={phase() !== "idle"}
      fallback={
        <div class={TAB_CLS}>
          <StatusView
            class="runtime-workspace runtime-workspace-empty relative flex-1"
            headline={t(
              props.pending ? "workspace.previewOpeningHeadline" : "workspace.runtimeNoPreview",
            )}
          />
        </div>
      }
    >
      <div
        class={[
          TAB_CLS,
          { "pointer-events-none invisible absolute inset-0 -z-10 opacity-0": prewarmHidden() },
        ]}
        aria-hidden={!props.active ? "true" : undefined}
        hidden={!props.active && !prewarmHidden()}
        inert={!props.active}
      >
        <div class="runtime-workspace relative flex-1">
          <Show
            when={phase() !== "starting"}
            fallback={
              <StatusView
                class="empty-workspace runtime-start-state"
                headline={startHeadline()}
                detail={closedPort() !== undefined ? frameStatus().detail : undefined}
                elapsed={startElapsed()}
                note={startFailure()}
                alert={retryError() || undefined}
                actions={
                  <Show when={canRetry() && (startFailure() || retryError())}>
                    <Button variant="quiet" disabled={retrying()} onClick={() => void retryMain()}>
                      {t("common.retry")}
                    </Button>
                  </Show>
                }
              />
            }
          >
            <div class="runtime-preview-shell flex min-h-0 min-w-0 flex-1 flex-col">
              <div
                class="runtime-preview-devbar flex h-[34px] min-h-[34px] flex-none items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-2"
                role="toolbar"
                aria-label={t("workspace.runtimePreviewNavAria")}
              >
                <div class="flex flex-none items-center gap-0.5">
                  {(
                    [
                      ["chevron-left", "common.back", () => navigateFrame("back")],
                      ["chevron-right", "workspace.runtimeForward", () => navigateFrame("forward")],
                      ["refresh", "workspace.runtimeReloadPreview", () => reload()],
                    ] as readonly (readonly [IconName, TranslationKey, () => void])[]
                  ).map(([icon, label, onClick]) => (
                    <button
                      type="button"
                      class="inline-grid size-6 min-h-0 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink pointer-coarse:size-9 [&_svg]:size-3.5"
                      aria-label={t(label)}
                      title={t(label)}
                      onClick={onClick}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </div>
                <form
                  class="flex min-w-0 flex-1 items-center"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const cur = untrack(frameState);
                    const raw = (routeDraft() ?? cur.routePath).trim();
                    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
                    if (normalized.startsWith("//")) return;
                    setRouteDraft(undefined);
                    dispatchFrame({ type: "set-route", path: normalized });
                    if (!cur.attached) reload();
                    else navigateFrame("goto", normalized);
                  }}
                >
                  <Input
                    type="text"
                    class="h-6 min-h-0 w-full min-w-0 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-input)_78%,transparent)] px-2.5 py-0 font-mono text-2xs text-ink shadow-none outline-none transition-[border-color,background-color] duration-[var(--duration-fast)] focus:border-line-accent focus:bg-input"
                    aria-label={t("workspace.runtimePreviewPathAria")}
                    value={routeDraft() ?? frameState().routePath}
                    onFocus={(e) => {
                      setRouteDraft(frameState().routePath);
                      e.currentTarget.select();
                    }}
                    onBlur={() => setRouteDraft(undefined)}
                    onValueChange={setRouteDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setRouteDraft(undefined);
                        e.currentTarget.blur();
                      }
                    }}
                  />
                </form>
                <Show
                  when={
                    (procState() === "failed" ||
                      procState() === "stopped" ||
                      procState() === "starting") &&
                    openLogs()
                  }
                >
                  {(logs) => (
                    <button
                      type="button"
                      class={[
                        "inline-flex h-6 min-h-0 flex-none cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle px-2 py-0 text-2xs font-medium transition-colors hover:opacity-90",
                        procState() === "starting"
                          ? "bg-chrome text-ink-muted hover:text-ink"
                          : "border-line-danger bg-danger-soft text-danger",
                      ]}
                      onClick={() => logs()()}
                      title={t("workspace.runtimeOpenIdeLogsTitle")}
                    >
                      <span
                        class={`size-1.5 rounded-pill ${procState() === "starting" ? "bg-ink-faint" : "bg-danger"}`}
                        aria-hidden="true"
                      />
                      <span>
                        {t(
                          procState() === "starting"
                            ? "workspace.runtimeStartingShort"
                            : "workspace.runtimeLogsShort",
                        )}
                      </span>
                    </button>
                  )}
                </Show>
                <Show when={props.onPickElementForAgent && !attempt()?.changeId}>
                  <button
                    type="button"
                    class={[
                      "inline-flex h-6 min-h-0 flex-none items-center gap-1.5 rounded-pill border px-2 py-0 text-2xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-3.5",
                      pickMode() !== "idle"
                        ? "border-line-accent bg-accent text-river-deep"
                        : "border-line-subtle bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    ]}
                    disabled={!canPickElement()}
                    aria-pressed={pickMode() !== "idle" ? "true" : "false"}
                    aria-label={t(
                      pickMode() === "idle"
                        ? "workspace.runtimePickElement"
                        : "workspace.runtimePickElementCancel",
                    )}
                    title={t(
                      pickMode() === "idle"
                        ? "workspace.runtimePickElementTip"
                        : "workspace.runtimePickElementCancel",
                    )}
                    onClick={togglePicking}
                  >
                    <Icon name="crosshair" />
                    {t("workspace.runtimePickElement")}
                  </button>
                </Show>
                <fieldset
                  class="m-0 flex flex-none items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_40%,transparent)] p-0.5"
                  aria-label={t("workspace.runtimeViewportSizeAria")}
                >
                  {VIEWPORTS.map(([id, icon, aria, title]) => (
                    <button
                      type="button"
                      class={[
                        "inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors [&_svg]:size-3.5",
                        viewport() === id
                          ? "bg-segment-active text-ink shadow-segment-active"
                          : "bg-transparent text-ink-muted hover:text-ink",
                      ]}
                      aria-label={t(aria)}
                      aria-pressed={viewport() === id ? "true" : "false"}
                      title={t(title)}
                      onClick={() => setViewport(id)}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </fieldset>
              </div>
              <div
                class={[
                  "runtime-frame relative flex min-h-0 min-w-0 flex-1 justify-center overflow-auto",
                  { "bg-subpane p-3": viewport() !== "desktop" },
                ]}
                aria-busy={phase() === "loading" ? "true" : "false"}
              >
                <Show when={phase() === "loading"}>
                  <div
                    class="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-[color-mix(in_srgb,var(--color-river-deep)_18%,transparent)]"
                    aria-hidden="true"
                  >
                    <div class="h-full w-1/3 animate-pulse rounded-pill bg-river-deep" />
                  </div>
                </Show>
                <iframe
                  ref={(el) => {
                    frame = el;
                  }}
                  class={[
                    "h-full min-h-0 min-w-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible",
                    VIEWPORT_CLS[viewport()],
                  ]}
                  title={t("workspace.runtimeKabiroPreview")}
                  data-runtime-attempt-id={workspaceID()}
                  src={frameSrc()}
                  sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-downloads allow-popups"
                  allow=""
                  inert={frameInert()}
                  aria-hidden={frameInert() ? "true" : undefined}
                  onLoad={() => {
                    stopPicking();
                    const src = frameSrc();
                    if (!src || src === "about:blank" || frameState().phase === "failed") return;
                    dispatchFrame({ type: "dom-load" });
                    notifyUse();
                  }}
                  onError={() => dispatchFrame({ type: "dom-error" })}
                />
                <Show when={workspaceID() && phase() === "ready" ? attempt()?.changeId : undefined}>
                  {(changeID) => (
                    <Loading fallback={null}>
                      <PreviewReview
                        projectID={props.projectID}
                        changeID={changeID()}
                        attemptID={workspaceID() ?? ""}
                        userID={props.userID}
                        canDevelop={props.canDevelop}
                        active={props.active !== false}
                        onOpenTicket={
                          props.onOpenTicket ? () => props.onOpenTicket?.(changeID()) : undefined
                        }
                        frame={() => frame}
                        bridge={bridge}
                      />
                    </Loading>
                  )}
                </Show>
                <Show
                  when={
                    phase() === "ready"
                      ? appResponseNotice(frameState().appStatus, app())
                      : undefined
                  }
                >
                  {(notice) => (
                    <div
                      class="runtime-app-notice absolute end-3 bottom-3 flex max-w-[calc(100%-var(--space-6))] items-center gap-2.5 rounded-md bg-document-popover px-3 py-2 text-sm text-ink-muted"
                      role="status"
                    >
                      <span>{notice()}</span>
                      <Show when={openLogs()}>
                        {(logs) => (
                          <Button
                            variant="quiet"
                            size="sm"
                            class="flex-none"
                            onClick={() => logs()()}
                          >
                            {t("workspace.runtimeViewLogs")}
                          </Button>
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
                <Show when={frameInert()}>
                  <StatusView
                    class="runtime-frame-state empty-workspace absolute inset-0 bg-subpane p-6 text-ink-muted [backdrop-filter:var(--backdrop-window)]"
                    ariaLabel={t("workspace.runtimePreviewConnectionAria")}
                    headline={inertHeadline()}
                    note={frameStatus().cause}
                    detail={showActions() ? frameStatus().detail : undefined}
                    elapsed={inertElapsed()}
                    actions={
                      <Show when={showActions()}>
                        <div class="flex flex-wrap items-center gap-2">
                          <Button
                            variant={phase() === "failed" ? "primary" : "quiet"}
                            size="md"
                            onClick={() => reload()}
                          >
                            {t("workspace.runtimeReloadView")}
                          </Button>
                          <Show when={openLogs()}>
                            {(logs) => (
                              <Button variant="quiet" size="md" onClick={() => logs()()}>
                                {t("workspace.runtimeViewLogsInIde")}
                              </Button>
                            )}
                          </Show>
                        </div>
                      </Show>
                    }
                  />
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
}
