import {
  createMemo,
  createSignal,
  For,
  Loading,
  lazy,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { AppPreview, RuntimeAttempt } from "./contracts";
import {
  appProcessCause,
  appResponseNotice,
  parsePreviewBridgeMessage,
  postIframeMessage,
  previewStatus,
  subscribeIframeMessages,
} from "./runtime-workspace-state";

const PreviewReview = lazy(() =>
  import("../review/preview").then((m) => ({ default: m.PreviewReview })),
);

export interface RuntimeReviewContext {
  projectID?: string | undefined;
  changeID: string;
  userID: string;
  canDevelop: boolean;
  onOpenTicket?: (() => void) | undefined;
}

type PreviewViewport = "desktop" | "tablet" | "mobile";
type FrameState = {
  kind: "loading" | "loaded" | "failed";
  gen: number;
  loadedOnce: boolean;
  unreachable?: boolean | undefined;
  appStatus?: number | undefined;
};

const VIEWPORT_FRAME_CLASS: Record<PreviewViewport, string> = {
  desktop: "w-full flex-1",
  tablet: "w-[768px] max-w-full rounded-md border border-line-default shadow-card",
  mobile: "w-[390px] max-w-full rounded-md border border-line-default shadow-card",
};
const VIEWPORT_OPTIONS: readonly {
  readonly id: PreviewViewport;
  readonly icon: IconName;
  readonly aria: TranslationKey;
  readonly title: TranslationKey;
}[] = [
  {
    id: "desktop",
    icon: "monitor",
    aria: "workspace.runtimeViewportDesktopAria",
    title: "workspace.runtimeViewportDesktopTitle",
  },
  {
    id: "tablet",
    icon: "tablet",
    aria: "workspace.runtimeViewportTabletAria",
    title: "workspace.runtimeViewportTabletTitle",
  },
  {
    id: "mobile",
    icon: "smartphone",
    aria: "workspace.runtimeViewportMobileAria",
    title: "workspace.runtimeViewportMobileTitle",
  },
];
const NAV_BTN =
  "bare-icon inline-grid size-6 place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink [&_svg]:size-3.5";
const TOOLBAR_PILL =
  "inline-flex h-6 min-h-0 flex-none items-center gap-1 rounded-pill border border-line-subtle px-2 py-0 text-[11px] font-medium transition-colors cursor-pointer";

function isolatedPreviewURL(accessURL: string, previewOrigin: string, routePath: string): string {
  const safeRoute = routePath.startsWith("/") && !routePath.startsWith("//") ? routePath : "/";
  if (safeRoute !== "/") return `${previewOrigin}${safeRoute}`;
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

type AttachedRuntimeFrameProps = {
  title: string;
  attemptID: string | undefined;
  appChannel?: string | undefined;
  attempt?:
    | (Pick<RuntimeAttempt, "state" | "failure" | "computeWait"> &
        Partial<Pick<RuntimeAttempt, "appReadyAt">>)
    | undefined;
  app?: (AppPreview & { ready?: boolean | undefined }) | undefined;
  url: string;
  reconnecting?: boolean;
  active?: boolean | undefined;
  review?: RuntimeReviewContext | undefined;
  onViewLogsInIDE?: ((process?: string) => void) | undefined;
};

export function AttachedRuntimeFrame(props: AttachedRuntimeFrameProps) {
  return (
    <Show when={props.url || "__empty__"} keyed>
      {(_url) => <AttachedRuntimeFrameBody {...props} />}
    </Show>
  );
}

function AttachedRuntimeFrameBody(props: AttachedRuntimeFrameProps) {
  const [frameState, setFrameState] = createSignal<FrameState>({
    kind: "loading",
    gen: 0,
    loadedOnce: false,
  });
  const [routePath, setRoutePath] = createSignal("/");
  const [routeDraft, setRouteDraft] = createSignal<string | undefined>(undefined);
  const [viewport, setViewport] = createSignal<PreviewViewport>("desktop");

  let attached = false;
  let originRedeemed = false;
  let disposed = false;
  let frame: HTMLIFrameElement | undefined;
  onCleanup(() => {
    disposed = true;
  });

  const previewOrigin = createMemo(() =>
    props.attemptID
      ? appRuntimeOrigin(location.origin, props.attemptID, props.appChannel ?? "app")
      : "",
  );
  const appReady = createMemo(() =>
    Boolean(
      props.app?.ready === true ||
        props.app?.process?.state === "running" ||
        props.attempt?.appReadyAt?.[props.appChannel ?? "app"],
    ),
  );
  const frameSrc = () =>
    props.app?.process?.state === "starting" && !appReady() && !frameState().loadedOnce
      ? undefined
      : props.url;

  const waited = createWaitElapsed(() => {
    const cur = frameState();
    return cur.kind === "loaded" ? undefined : `${props.url}:${cur.gen}`;
  });
  const processState = () => props.app?.process?.state;
  const startingProcess = () => processState() === "starting";
  const isBrowserLoading = () => frameState().kind === "loading" || Boolean(props.reconnecting);
  const isFailed = () => frameState().kind === "failed";
  const frameInert = () => isFailed() || !frameState().loadedOnce || Boolean(props.reconnecting);
  const isDelayed = () => frameState().kind === "loading" && waited() >= 35_000;
  const isUnreachable = () => isFailed() && Boolean(frameState().unreachable);
  const status = createMemo(() =>
    previewStatus({
      attempt: props.attempt,
      app: props.app,
      waited: isDelayed() ? Math.max(waited(), 30_000) : Math.min(waited(), 29_999),
      phase: isFailed() ? "failed" : "loading",
      unreachable: isUnreachable(),
    }),
  );
  const openLogs = () =>
    props.onViewLogsInIDE ? () => props.onViewLogsInIDE?.(props.appChannel ?? "app") : undefined;

  const postToFrame = (message: Record<string, unknown>, attemptID = props.attemptID) => {
    if (!attemptID || !attached) return;
    postIframeMessage(
      frame,
      attemptID === props.attemptID
        ? previewOrigin()
        : appRuntimeOrigin(location.origin, attemptID, props.appChannel ?? "app"),
      message,
    );
  };
  const notifyUse = (attemptID = props.active !== false ? props.attemptID : undefined) =>
    postToFrame({ type: "kabiro-runtime-use" }, attemptID);
  const navigateFrame = (action: "back" | "forward" | "goto", path?: string) =>
    postToFrame({ type: "kabiro-preview-navigate", action, ...(path ? { path } : {}) });

  function reload(resetGen = true) {
    if (!frame) return;
    const forceReauth = resetGen && untrack(frameState).kind === "failed";
    const target = resolvePreviewReloadTarget({
      accessURL: props.url,
      previewOrigin: untrack(previewOrigin),
      routePath: untrack(routePath),
      attached,
      originRedeemed,
      forceReauth,
    });
    setFrameState((prev) => ({
      kind: "loading",
      gen: resetGen ? prev.gen + 1 : prev.gen,
      loadedOnce: prev.loadedOnce,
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
          return setFrameState((prev) => ({
            ...prev,
            kind: "failed",
            unreachable: parsed.retryable,
          }));
        }
        attached = true;
        originRedeemed = true;
        setFrameState((prev) => ({
          kind: "loaded",
          gen: prev.gen,
          loadedOnce: true,
          appStatus: parsed.status,
        }));
        notifyUse();
      },
    ),
  );

  const navActions: readonly { icon: IconName; label: TranslationKey; onClick: () => void }[] = [
    { icon: "chevron-left", label: "common.back", onClick: () => navigateFrame("back") },
    {
      icon: "chevron-right",
      label: "workspace.runtimeForward",
      onClick: () => navigateFrame("forward"),
    },
    { icon: "refresh", label: "workspace.runtimeReloadPreview", onClick: () => reload() },
  ];

  return (
    <div class="runtime-preview-shell flex flex-1 min-w-0 min-h-0 flex-col">
      <Show when={props.active !== false ? props.attemptID : undefined} keyed>
        {(id) => {
          onSettled(() => notifyUse(id));
          return null;
        }}
      </Show>
      <Show when={!appReady() ? "waiting" : undefined} keyed>
        {(_waiting) => {
          onCleanup(() => {
            if (
              !disposed &&
              props.active !== false &&
              !props.reconnecting &&
              untrack(frameState).kind === "failed"
            )
              reload(false);
          });
          return null;
        }}
      </Show>
      <div
        class="runtime-preview-devbar flex h-[34px] min-h-[34px] flex-none items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-2"
        role="toolbar"
        aria-label={t("workspace.runtimePreviewNavAria")}
      >
        <div class="flex flex-none items-center gap-0.5">
          <For each={navActions}>
            {(a) => (
              <button
                type="button"
                class={NAV_BTN}
                aria-label={t(a.label)}
                title={t(a.label)}
                onClick={a.onClick}
              >
                <Icon name={a.icon} />
              </button>
            )}
          </For>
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
            (processState() === "failed" || processState() === "stopped" || startingProcess()) &&
            openLogs()
          }
        >
          {(logs) => (
            <button
              type="button"
              class={[
                TOOLBAR_PILL,
                "gap-1.5 hover:opacity-90",
                startingProcess()
                  ? "bg-chrome text-ink-muted hover:text-ink"
                  : "border-line-danger bg-danger-soft text-danger",
              ]}
              onClick={() => logs()()}
              title={t("workspace.runtimeOpenIdeLogsTitle")}
            >
              <span
                class={["size-1.5 rounded-pill", startingProcess() ? "bg-ink-faint" : "bg-danger"]}
                aria-hidden="true"
              />
              <span>
                {t(
                  startingProcess()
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
          <For each={VIEWPORT_OPTIONS}>
            {(opt) => (
              <button
                type="button"
                class={[
                  "inline-grid size-[22px] min-h-0 place-items-center rounded-pill border-0 p-0 transition-colors [&_svg]:size-3.5",
                  viewport() === opt.id
                    ? "bg-segment-active text-ink shadow-segment-active"
                    : "bg-transparent text-ink-muted hover:text-ink",
                ]}
                aria-label={t(opt.aria)}
                aria-pressed={viewport() === opt.id ? "true" : "false"}
                title={t(opt.title)}
                onClick={() => setViewport(opt.id)}
              >
                <Icon name={opt.icon} />
              </button>
            )}
          </For>
        </fieldset>
      </div>

      <div
        class={[
          "runtime-frame relative flex flex-1 min-w-0 min-h-0 justify-center overflow-auto",
          {
            "p-3 bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]":
              viewport() !== "desktop",
          },
        ]}
        aria-busy={isBrowserLoading() ? "true" : "false"}
      >
        <Show when={isBrowserLoading()}>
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
            "min-w-0 h-full min-h-0 border-0 bg-[var(--terminal-background)] [&[inert]]:invisible",
            VIEWPORT_FRAME_CLASS[viewport()],
          ]}
          title={t("workspace.runtimeKabiroPreview")}
          data-runtime-attempt-id={props.attemptID}
          src={frameSrc()}
          inert={frameInert()}
          aria-hidden={frameInert() ? "true" : undefined}
          onLoad={() => {
            const src = frameSrc();
            const cur = frameState();
            if (!src || src === "about:blank" || cur.kind === "failed") return;
            setFrameState({
              kind: "loaded",
              gen: cur.gen,
              loadedOnce: true,
              appStatus: cur.appStatus,
            });
            notifyUse();
          }}
          onError={() => {
            originRedeemed = false;
            setFrameState((prev) => ({
              kind: "failed",
              gen: prev.gen,
              loadedOnce: prev.loadedOnce,
            }));
          }}
        />
        <Show when={props.attemptID && frameState().kind === "loaded" ? props.review : undefined}>
          {(review) => (
            <Loading fallback={null}>
              <PreviewReview
                projectID={review().projectID}
                changeID={review().changeID}
                attemptID={props.attemptID ?? ""}
                userID={review().userID}
                canDevelop={review().canDevelop}
                active={props.active !== false}
                onOpenTicket={review().onOpenTicket}
                frame={() => frame}
                runtimeOrigin={previewOrigin()}
              />
            </Loading>
          )}
        </Show>
        <Show
          when={
            frameState().kind === "loaded"
              ? appResponseNotice(frameState().appStatus, props.app)
              : undefined
          }
        >
          {(notice) => (
            <div
              class="runtime-app-notice absolute end-3 bottom-3 flex items-center gap-2.5 px-3 py-2 rounded-xs bg-document-popover text-ink-muted text-sm max-w-[calc(100%-var(--space-6))]"
              role="status"
            >
              <span>{notice()}</span>
              <Show when={openLogs()}>
                {(logs) => (
                  <button
                    type="button"
                    class="quiet-button flex-none text-xs"
                    onClick={() => logs()()}
                  >
                    {t("workspace.runtimeViewLogs")}
                  </button>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show when={frameInert()}>
          <div
            class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
            role="status"
            aria-label={t("workspace.runtimePreviewConnectionAria")}
          >
            <Show when={!props.reconnecting} fallback={<p>{t("workspace.runtimeReconnecting")}</p>}>
              <p>
                {isUnreachable() && !appProcessCause(props.app?.process)
                  ? t("workspace.runtimePreviewUnreachable")
                  : status().headline}
              </p>
              <Show when={status().cause}>{(cause) => <p role="note">{cause()}</p>}</Show>
              <Show when={isFailed() || isDelayed() ? status().detail : undefined}>
                {(detail) => <p>{detail()}</p>}
              </Show>
              <Show when={waited() >= 5_000}>
                <p aria-live="off">
                  {t(isFailed() ? "workspace.runtimeTryingFor" : "workspace.runtimeWaitingFor", {
                    elapsed: waitLabel(waited()),
                  })}
                </p>
              </Show>
              <Show when={isFailed() || isDelayed()}>
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class={isFailed() ? "primary-button" : "quiet-button"}
                    onClick={() => reload()}
                  >
                    {t("workspace.runtimeReloadView")}
                  </button>
                  <Show when={openLogs()}>
                    {(logs) => (
                      <button type="button" class="quiet-button" onClick={() => logs()()}>
                        {t("workspace.runtimeViewLogsInIde")}
                      </button>
                    )}
                  </Show>
                </div>
              </Show>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
