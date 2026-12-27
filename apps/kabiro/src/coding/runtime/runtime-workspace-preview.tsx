import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Loading, onCleanup, onSettled, Show, untrack } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { definePanel } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import {
  appProcessCause,
  appResponseNotice,
  type PreviewPaneTarget,
  parsePreviewBridgeMessage,
  postIframeMessage,
  previewStatus,
  retryableMainPreview,
  runtimeReconnecting,
  runtimeWorkspaceURL,
  subscribeIframeMessages,
} from "./runtime-workspace-state";

const PreviewReview = definePanel(async () => (await import("../review/preview")).PreviewReview);

type PreviewViewport = "desktop" | "tablet" | "mobile";
type FrameState = {
  phase: "loading" | "ready" | "failed";
  gen: number;
  loadedOnce: boolean;
  unreachable?: boolean | undefined;
  appStatus?: number | undefined;
};

export type PreviewPaneProps = {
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

function isolatedPreviewURL(accessURL: string, previewOrigin: string, routePath: string) {
  if (routePath.startsWith("/") && !routePath.startsWith("//") && routePath !== "/")
    return `${previewOrigin}${routePath}`;
  try {
    const raw = new URL(accessURL, "http://kabiro.local").searchParams.get("path") ?? "";
    const stripped = raw.replace(
      /^\/runtime\/[0-9a-f-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)/,
      "",
    );
    if (stripped.startsWith("/") && !stripped.startsWith("//"))
      return `${previewOrigin}${stripped}`;
  } catch {}
  return `${previewOrigin}/`;
}

export function resolvePreviewReloadTarget(input: {
  accessURL: string;
  previewOrigin: string;
  routePath: string;
  attached: boolean;
  originRedeemed: boolean;
  forceReauth?: boolean;
}): { kind: "post-reload" } | { kind: "navigate"; url: string } {
  if (!input.forceReauth && input.previewOrigin) {
    if (input.attached) return { kind: "post-reload" };
    if (input.originRedeemed)
      return {
        kind: "navigate",
        url: isolatedPreviewURL(input.accessURL, input.previewOrigin, input.routePath),
      };
  }
  return { kind: "navigate", url: input.accessURL };
}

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
  const [frameState, setFrameState] = createSignal<FrameState>({
    phase: "loading",
    gen: 0,
    loadedOnce: false,
  });
  const [routePath, setRoutePath] = createSignal("/");
  const [routeDraft, setRouteDraft] = createSignal<string | undefined>();
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");
  const [retrying, setRetrying] = createSignal(false);
  const [retryError, setRetryError] = createSignal("");

  let [attached, originRedeemed, disposed] = [false, false, false];
  let frame: HTMLIFrameElement | undefined;
  onCleanup(() => {
    disposed = true;
  });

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
        )
      : undefined,
  );
  const reconnecting = () => runtimeReconnecting(attempt());
  const previewOrigin = createMemo(() =>
    workspaceID()
      ? appRuntimeOrigin(
          location.origin,
          workspaceID() as string,
          props.preview?.appChannel ?? "app",
        )
      : "",
  );
  const phase = createMemo<"idle" | "starting" | "loading" | "ready" | "failed">(() =>
    !props.preview ? "idle" : !url() ? "starting" : reconnecting() ? "loading" : frameState().phase,
  );

  createChangeEffect(
    () => `${props.projectID}:${props.preview?.id ?? ""}:${workspaceID() ?? ""}|${url() ?? ""}`,
    () => {
      [attached, originRedeemed] = [false, false];
      setFrameState({ phase: "loading", gen: 0, loadedOnce: false });
      setRoutePath("/");
      setRouteDraft(undefined);
      setRetrying(false);
      setRetryError("");
    },
  );

  const waited = createWaitElapsed(() => {
    const p = phase();
    if (p === "idle" || p === "ready") return undefined;
    return p === "starting"
      ? reconnecting()
        ? undefined
        : (attempt()?.state ?? "pending")
      : `${url()}:${frameState().gen}`;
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
    if (!targetID || !attached) return;
    postIframeMessage(
      frame,
      targetID === workspaceID()
        ? previewOrigin()
        : appRuntimeOrigin(location.origin, targetID, props.preview?.appChannel ?? "app"),
      message,
    );
  };
  const notifyUse = (targetID = props.active !== false ? workspaceID() : undefined) =>
    postToFrame({ type: "kabiro-runtime-use" }, targetID);
  const navigateFrame = (action: "back" | "forward" | "goto", path?: string) =>
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });

  function reload(resetGen = true) {
    const u = untrack(url);
    if (!frame || !u) return;
    const forceReauth = resetGen && untrack(frameState).phase === "failed";
    const target = resolvePreviewReloadTarget({
      accessURL: u,
      previewOrigin: untrack(previewOrigin),
      routePath: untrack(routePath),
      attached,
      originRedeemed,
      forceReauth,
    });
    setFrameState((p) => ({
      phase: "loading",
      gen: resetGen ? p.gen + 1 : p.gen,
      loadedOnce: p.loadedOnce,
    }));
    if (target.kind === "post-reload") {
      postToFrame({ type: "kabiro-preview-navigate", action: "reload" });
      if (resetGen) attached = false;
      return;
    }
    if (resetGen) {
      attached = false;
      if (forceReauth) originRedeemed = false;
    }
    frame.src = target.url;
  }

  onSettled(() =>
    subscribeIframeMessages(
      () => frame,
      () => untrack(previewOrigin),
      (_data, event) => {
        const origin = untrack(previewOrigin);
        const parsed = origin
          ? parsePreviewBridgeMessage(event, origin, frame?.contentWindow)
          : undefined;
        if (!parsed) return;
        if (parsed.kind === "location") {
          originRedeemed = true;
          return setRoutePath(parsed.path);
        }
        if (parsed.kind === "failed") {
          originRedeemed = parsed.retryable;
          return setFrameState((p) => ({ ...p, phase: "failed", unreachable: parsed.retryable }));
        }
        [attached, originRedeemed] = [true, true];
        setFrameState((p) => ({
          phase: "ready",
          gen: p.gen,
          loadedOnce: true,
          appStatus: parsed.status,
        }));
        notifyUse();
      },
    ),
  );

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
        !disposed &&
        props.active !== false &&
        !reconnecting() &&
        untrack(frameState).phase === "failed"
      )
        reload(false);
    },
  );

  const frameStatus = createMemo(() =>
    previewStatus({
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
    if (retrying() || !canRetry() || !props.preview) return;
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

  const startHeadline = () => {
    const a = attempt();
    if (retrying()) return t("workspace.runtimeStartingMainPreview");
    if (reconnecting()) return t("workspace.runtimeReconnecting");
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
  const frameInert = () => phase() === "failed" || !frameState().loadedOnce || reconnecting();
  const showActions = () => phase() === "failed" || (phase() === "loading" && waited() >= 35_000);
  const startFailure = () => {
    if (reconnecting()) return undefined;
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
    reconnecting()
      ? t("workspace.runtimeReconnecting")
      : phase() === "failed" && frameState().unreachable && !appProcessCause(app()?.process)
        ? t("workspace.runtimePreviewUnreachable")
        : frameStatus().headline;
  const inertElapsed = () =>
    !reconnecting() && waited() >= 5_000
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
                      class="bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5"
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
                    const raw = (routeDraft() ?? routePath()).trim();
                    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
                    if (normalized.startsWith("//")) return;
                    setRouteDraft(undefined);
                    setRoutePath(normalized);
                    if (!attached) reload();
                    else navigateFrame("goto", normalized);
                  }}
                >
                  <Input
                    type="text"
                    class="h-6 min-h-0 w-full min-w-0 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-input)_78%,transparent)] px-2.5 py-0 font-mono text-[11.5px] text-ink shadow-none outline-none transition-[border-color,background-color] duration-150 focus:border-line-accent focus:bg-input"
                    aria-label={t("workspace.runtimePreviewPathAria")}
                    value={routeDraft() ?? routePath()}
                    onFocus={(e) => {
                      setRouteDraft(routePath());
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
                        "inline-flex h-6 min-h-0 flex-none cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle px-2 py-0 text-[11px] font-medium transition-colors hover:opacity-90",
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
                  inert={frameInert()}
                  aria-hidden={frameInert() ? "true" : undefined}
                  onLoad={() => {
                    const [src, cur] = [frameSrc(), frameState()];
                    if (!src || src === "about:blank" || cur.phase === "failed") return;
                    setFrameState({
                      phase: "ready",
                      gen: cur.gen,
                      loadedOnce: true,
                      appStatus: cur.appStatus,
                    });
                    notifyUse();
                  }}
                  onError={() => {
                    originRedeemed = false;
                    setFrameState((p) => ({
                      phase: "failed",
                      gen: p.gen,
                      loadedOnce: p.loadedOnce,
                    }));
                  }}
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
                        runtimeOrigin={previewOrigin()}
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
                      class="runtime-app-notice absolute end-3 bottom-3 flex max-w-[calc(100%-var(--space-6))] items-center gap-2.5 rounded-xs bg-document-popover px-3 py-2 text-sm text-ink-muted"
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
                    note={reconnecting() ? undefined : frameStatus().cause}
                    detail={!reconnecting() && showActions() ? frameStatus().detail : undefined}
                    elapsed={inertElapsed()}
                    actions={
                      <Show when={!reconnecting() && showActions()}>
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
