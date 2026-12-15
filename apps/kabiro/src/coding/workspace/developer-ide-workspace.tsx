import { createMemo, createSignal, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { createSettledMount } from "../../app/ui/client";
import { resolvedTheme } from "../../app/ui/theme";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import {
  ensurePersonalSource,
  ensureWorkspaceSource,
  getWorkspaceSource,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import type { WorkspaceSourceView } from "./contracts";
import {
  type ActivityNavigationRequest,
  classifyWorkspaceSource,
  createDeveloperIDESession,
  type DevelopmentPreviewMessage,
  developmentPreviewMessage,
  type EditorPhase,
  editorFrameOverlayMessage,
  handleEditorFrameMessage,
  type IDEThemePalette,
  SHARED_EDITOR_URL,
  selectedSourcePreparation,
  sourceAccessMessage,
  sourceWaitDetailMessage,
} from "./ide-messages";

export function DeveloperIDEWorkspace(props: {
  userID: string;
  projectID: string | undefined;
  allowed: boolean;
  preparingSelection?: boolean;
  workspaceID: string | undefined;
  preparationFailure?: string | undefined;
  onRetrySelection?: (() => void) | undefined;
  onStartSelection?: (() => Promise<void>) | undefined;
  active: boolean;
  onDevelopmentPreview: (message: DevelopmentPreviewMessage) => void;
  navigation?: ActivityNavigationRequest | undefined;
  onNavigationOutcome?: ((id: string, error?: string) => void) | undefined;
  focusServiceLogs?: { id: string; process?: string | undefined } | undefined;
  onFocusServiceLogsHandled?: ((id: string) => void) | undefined;
  onActiveFile?: ((workspaceID: string, path: string | undefined) => void) | undefined;
  onSubmitTicket?: ((workspaceID: string) => void) | undefined;
}) {
  const canAttach = createMemo(() => Boolean(props.projectID && props.allowed));
  const [editorPhase, setEditorPhase] = createSignal<EditorPhase>(
    (): EditorPhase =>
      canAttach() ? { kind: "loading-frame", slow: false, reconnecting: false } : { kind: "idle" },
  );
  const sourceScope = createMemo(() => `${props.workspaceID ?? ""}:${Boolean(props.allowed)}`);
  const [sourceActionError, setSourceActionError] = createSignal(() => {
    sourceScope();
    return "";
  });
  const [sourceRecovering, setSourceRecovering] = createSignal(() => {
    sourceScope();
    return false;
  });
  const [startingSelection, setStartingSelection] = createSignal(false);
  const [frameReloadCount, setFrameReloadCount] = createSignal(0);
  const session = createDeveloperIDESession();
  let frame: HTMLIFrameElement | undefined;
  let container: HTMLDivElement | undefined;
  let frameReloadNonce = 0;
  let lastSentThemeKey: string | undefined;
  let lastFocusedLogID: string | undefined;

  const themeSyncKey = (theme: "light" | "dark", palette: IDEThemePalette) =>
    `${theme}|${palette.accent ?? ""}|${palette.surfaceRGB ?? ""}`;

  const sourceQuery = createLiveQuery<
    WorkspaceSourceView,
    { projectID: string; workspaceID: string }
  >({
    scope: () =>
      props.active && props.allowed && props.projectID && props.workspaceID
        ? { projectID: props.projectID, workspaceID: props.workspaceID }
        : undefined,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "lifecycle",
      resourceId: projectID,
    }),
    staleCacheKey: ({ workspaceID }) => `workspace-source:${workspaceID}`,
    fetch: async ({ workspaceID }, signal) => {
      const source = await getWorkspaceSource({
        ...(signal ? { signal } : {}),
        data: [workspaceID],
      });
      if (source.workspaceID !== workspaceID)
        throw new Error("File access returned a different Workspace. Nothing was selected.");
      return source;
    },
    fallbackError: "Workspace files are unavailable.",
    onSuccess: () => setSourceActionError(""),
  });

  const readSurfacePalette = (): IDEThemePalette => {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") return {};
    const target = container?.closest<HTMLElement>("[data-background]") ?? document.documentElement;
    const styles = getComputedStyle(target);
    const accent = styles.getPropertyValue("--color-river-deep").trim();
    const surfaceRGB = styles.getPropertyValue("--surface-rgb").trim();
    return { ...(accent ? { accent } : {}), ...(surfaceRGB ? { surfaceRGB } : {}) };
  };

  const buildFrameURL = (reload?: number, workspaceID?: string, projectID?: string): string => {
    const theme = untrack(resolvedTheme);
    const params = new URLSearchParams({ theme });
    if (workspaceID) params.set("workspace", workspaceID);
    else if (projectID) params.set("project", projectID);
    const palette = readSurfacePalette();
    if (palette.accent) params.set("accent", palette.accent);
    if (palette.surfaceRGB) params.set("surface", palette.surfaceRGB);
    if (reload) params.set("reload", String(reload));
    lastSentThemeKey = themeSyncKey(theme, palette);
    return `${SHARED_EDITOR_URL}&${params.toString()}`;
  };

  const attached = createMemo(() => editorPhase().kind !== "idle");
  const initialFrameSrc = createMemo(() =>
    attached()
      ? buildFrameURL(
          undefined,
          untrack(() => props.workspaceID),
          untrack(() => props.projectID),
        )
      : undefined,
  );
  const ready = () => editorPhase().kind === "ready";
  const selected = () => {
    const phase = editorPhase();
    return phase.kind === "ready" ? phase.selectedWorkspaceID : undefined;
  };
  const currentSource = () => {
    const data = sourceQuery.data();
    return data && data.workspaceID === props.workspaceID ? data : undefined;
  };
  const sourceStatus = () => classifyWorkspaceSource(currentSource());
  const availableSource = () => (sourceStatus().available ? props.workspaceID : undefined);
  const sourceState = () => sourceStatus().state;
  const fileError = () =>
    availableSource() === props.workspaceID && props.workspaceID
      ? ""
      : sourceAccessMessage(
          sourceActionError() ||
            sourceStatus().error ||
            sourceQuery.error() ||
            props.preparationFailure ||
            "",
        );
  const preparingFiles = () =>
    !fileError() && ready() && (!props.workspaceID || selected() !== props.workspaceID);
  const filesWaited = createWaitElapsed(() =>
    preparingFiles() ? `${props.workspaceID ?? "selection"}:${sourceState() ?? ""}` : undefined,
  );
  const frameWaited = createWaitElapsed(() =>
    editorPhase().kind === "loading-frame" ? `frame:${frameReloadCount()}` : undefined,
  );
  const editorOrigin = () =>
    attached() ? developerIDEOrigin(window.location.origin, props.userID) : undefined;

  const postToFrame = (payload: Record<string, unknown>, origin = editorOrigin()) => {
    if (origin) frame?.contentWindow?.postMessage(payload, origin);
  };

  const reloadFrame = (workspaceID = untrack(() => props.workspaceID)) => {
    if (!frame || !attached()) return;
    const next = ++frameReloadNonce;
    setFrameReloadCount(next);
    frame.src = buildFrameURL(
      next,
      workspaceID,
      untrack(() => props.projectID),
    );
  };

  const preparation = selectedSourcePreparation(async (projectID) => {
    await ensurePersonalSource({ signal: AbortSignal.timeout(15_000), data: [projectID] });
  });

  createChangeEffect(
    () => [props.projectID, props.workspaceID, props.allowed, props.preparingSelection] as const,
    ([projectID, workspaceID, allowed, preparingSelection], prev) => {
      if (!prev || prev[1] !== workspaceID || prev[2] !== allowed) session.abort("sourceRecovery");
      if (!projectID || !allowed) session.abort("frameReload");
      if (projectID && workspaceID) preparation.markPrepared(projectID);
      preparation.select(allowed && !preparingSelection && !workspaceID ? projectID : undefined);
    },
  );

  async function recoverWorkspaceSource(workspaceID: string) {
    if (!props.allowed || sourceRecovering()) return;
    const cancel = session.start("sourceRecovery");
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(150_000)]);
    setSourceRecovering(true);
    setSourceActionError("");
    try {
      const source = await ensureWorkspaceSource({ signal, data: [workspaceID] });
      signal.throwIfAborted();
      if (props.workspaceID !== workspaceID || !props.allowed) return;
      if (source.workspaceID !== workspaceID)
        throw new Error(
          "The file access check returned a different Workspace. Nothing was selected.",
        );
      sourceQuery.mutate(source);
    } catch (cause) {
      if (cancel.signal.aborted) return;
      setSourceActionError(
        signal.aborted
          ? "The file access check timed out. Keep your editor buffer; retry only checks the current Source."
          : cause instanceof Error
            ? plainErrorMessage(cause.message)
            : "File access could not recover.",
      );
    } finally {
      if (session.clearIfCurrent("sourceRecovery", cancel)) setSourceRecovering(false);
    }
  }

  async function retrySource() {
    if (props.workspaceID) return recoverWorkspaceSource(props.workspaceID);
    if (props.onRetrySelection) return props.onRetrySelection();
    const { onStartSelection: start, projectID, allowed, workspaceID } = props;
    if (!allowed || workspaceID || !start || startingSelection()) return;
    setStartingSelection(true);
    setSourceActionError("");
    try {
      await start();
    } catch (cause) {
      if (props.projectID === projectID && props.onStartSelection === start && !props.workspaceID)
        setSourceActionError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : "Workspace Start is unconfirmed. Check its recorded state before retrying.",
        );
    } finally {
      setStartingSelection(false);
    }
  }

  // Lean reactive workspace selection: send once immediately, and fall back to a single stall timeout.
  createChangeEffect(
    () =>
      [
        props.workspaceID,
        props.allowed,
        availableSource(),
        selected(),
        ready(),
        editorOrigin(),
      ] as const,
    ([workspaceID, allowed, sourceID, selectedID, editorReady, origin]) => {
      const setStalled = (stalled: boolean) =>
        setEditorPhase((p) =>
          p.kind === "ready" && Boolean(p.selectionStalled) !== stalled
            ? { ...p, selectionStalled: stalled }
            : p,
        );
      setStalled(false);
      if (
        !allowed ||
        !editorReady ||
        !workspaceID ||
        sourceID !== workspaceID ||
        selectedID === workspaceID ||
        !origin
      )
        return;
      postToFrame({ type: "kabiro:select-workspace", workspaceID }, origin);
      const timer = setTimeout(() => {
        if (!selected() && frame && attached() && frameReloadNonce === 0) {
          setEditorPhase({ kind: "loading-frame", slow: false, reconnecting: false });
          reloadFrame(workspaceID);
          return;
        }
        postToFrame({ type: "kabiro:select-workspace", workspaceID }, origin);
        setStalled(true);
      }, 6_000);
      return () => clearTimeout(timer);
    },
  );

  const pushTheme = (
    allowed: boolean,
    editorReady: boolean,
    origin: string | undefined,
    theme: "light" | "dark",
  ) => {
    if (!allowed || !editorReady || !origin) return;
    queueMicrotask(() => {
      const palette = readSurfacePalette();
      const key = themeSyncKey(theme, palette);
      if (key === lastSentThemeKey) return;
      lastSentThemeKey = key;
      postToFrame(
        {
          type: "kabiro:set-theme",
          theme,
          ...(palette.accent ? { accent: palette.accent } : {}),
          ...(palette.surfaceRGB ? { surfaceRGB: palette.surfaceRGB } : {}),
        },
        origin,
      );
    });
  };

  // Push theme preferences, runtime refreshes, service-log focus, and activity navigation.
  createChangeEffect(
    () =>
      [
        props.allowed,
        ready(),
        editorOrigin(),
        resolvedTheme(),
        props.active,
        selected(),
        sourceState(),
        sourceStatus().available,
        props.focusServiceLogs,
        props.navigation,
        props.workspaceID,
      ] as const,
    (
      [
        allowed,
        editorReady,
        origin,
        theme,
        active,
        selectedID,
        state,
        avail,
        focusLogs,
        target,
        workspaceID,
      ],
      prev,
    ) => {
      if (
        !prev ||
        prev[0] !== allowed ||
        prev[1] !== editorReady ||
        prev[2] !== origin ||
        prev[3] !== theme ||
        prev[4] !== active
      )
        pushTheme(allowed, editorReady, origin, theme);
      if (
        prev &&
        selectedID &&
        editorReady &&
        origin &&
        (prev[5] !== selectedID ||
          prev[6] !== state ||
          prev[7] !== avail ||
          prev[1] !== editorReady ||
          prev[2] !== origin)
      )
        postToFrame({ type: "kabiro:refresh-runtime" }, origin);
      if (
        focusLogs &&
        allowed &&
        active &&
        editorReady &&
        origin &&
        lastFocusedLogID !== focusLogs.id
      ) {
        lastFocusedLogID = focusLogs.id;
        postToFrame(
          {
            type: "kabiro:focus-service-logs",
            ...(focusLogs.process ? { process: focusLogs.process } : {}),
          },
          origin,
        );
        props.onFocusServiceLogsHandled?.(focusLogs.id);
      }
      if (
        target &&
        allowed &&
        active &&
        editorReady &&
        target.workspaceID === workspaceID &&
        selectedID === workspaceID &&
        origin &&
        session.markNavigationSent(target.id)
      )
        postToFrame({ ...target, type: "kabiro:open-activity" }, origin);
    },
  );

  onSettled(() => {
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frame?.contentWindow || event.origin !== editorOrigin()) return;
      handleEditorFrameMessage(event.data, {
        workspaceID: props.workspaceID,
        selectedWorkspaceID: selected(),
        navigation: props.navigation,
        session,
        parsePreview: developmentPreviewMessage,
        onPreview: (preview) => props.onDevelopmentPreview(preview),
        onNavigationOutcome: (id, error) => props.onNavigationOutcome?.(id, error),
        onActiveFile: (workspaceID, path) => props.onActiveFile?.(workspaceID, path),
        onSubmitTicket: (workspaceID) => props.onSubmitTicket?.(workspaceID),
        onReady: () =>
          setEditorPhase((p) =>
            p.kind === "idle"
              ? p
              : {
                  kind: "ready",
                  selectedWorkspaceID: p.kind === "ready" ? p.selectedWorkspaceID : undefined,
                },
          ),
        onWorkspaceSelected: (id) =>
          setEditorPhase((p) =>
            p.kind === "ready" ? { ...p, selectedWorkspaceID: id, selectionStalled: false } : p,
          ),
      });
    };
    window.addEventListener("message", receive);
    let observer: MutationObserver | undefined;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
      const bgHost =
        container?.closest<HTMLElement>("[data-background]") ?? document.documentElement;
      observer = new MutationObserver(() => {
        if (untrack(() => props.active))
          pushTheme(
            untrack(() => props.allowed),
            untrack(ready),
            untrack(editorOrigin),
            untrack(resolvedTheme),
          );
      });
      observer.observe(bgHost, { attributes: true, attributeFilter: ["data-background"] });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-background"],
      });
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener("message", receive);
      preparation.close();
      session.abortAll();
    };
  });

  const scheduleErrorReload = () => {
    session.abort("frameReload");
    const cancel = session.start("frameReload");
    setEditorPhase((p) => (p.kind === "loading-frame" ? { ...p, reconnecting: true } : p));
    const timer = setTimeout(() => {
      if (cancel.signal.aborted) return;
      session.clearIfCurrent("frameReload", cancel);
      setEditorPhase((p) => (p.kind === "loading-frame" ? { ...p, reconnecting: false } : p));
      if (!ready()) reloadFrame();
    }, 1_500);
    cancel.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        session.clearIfCurrent("frameReload", cancel);
      },
      { once: true },
    );
  };

  const isEditorSlow = () => editorPhase().kind === "loading-frame" && frameWaited() >= 30_000;
  const effectivePhase = (): EditorPhase => {
    const p = editorPhase();
    return p.kind === "loading-frame" ? { ...p, slow: frameWaited() >= 30_000 } : p;
  };
  const isSelectionStalled = () => {
    const p = editorPhase();
    return p.kind === "ready" && Boolean(p.selectionStalled);
  };
  const ideOverlayActive = () => !ready() || !props.workspaceID || selected() !== props.workspaceID;
  const ideOverlayMounted = createSettledMount(ideOverlayActive);

  return (
    <div
      ref={container}
      class="runtime-workspace-tab flex min-w-0 min-h-0 col-span-full [&[hidden]]:hidden [&>.runtime-workspace]:relative [&>.runtime-workspace]:flex-1"
      aria-hidden={!props.active ? "true" : undefined}
      hidden={!props.active && !attached()}
      inert={!props.active || !props.allowed}
    >
      <div class="runtime-workspace relative flex-1">
        <Show
          when={initialFrameSrc()}
          fallback={
            <div class="empty-workspace" role="status">
              <p>{t("workspace.idePreparingEditor")}</p>
            </div>
          }
        >
          {(src) => (
            <div
              class="runtime-frame relative flex flex-1 min-w-0 min-h-0"
              inert={!ready()}
              aria-busy={!ready() ? "true" : "false"}
            >
              <iframe
                class="w-full min-w-0 h-full min-h-0 flex-1 border-0 bg-transparent [&[inert]]:invisible"
                title={t("workspace.ideTitle")}
                ref={frame}
                src={src()}
                data-workspace-id={selected()}
                onError={scheduleErrorReload}
              />
              <Show when={ideOverlayMounted()}>
                <div
                  class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
                  data-settled={!ideOverlayActive() ? "true" : undefined}
                  aria-hidden={!ideOverlayActive() ? "true" : undefined}
                  role="status"
                >
                  <p>
                    {!ready()
                      ? editorFrameOverlayMessage(effectivePhase())
                      : isSelectionStalled()
                        ? t("workspace.ideEditorStillOpening")
                        : t("workspace.ideOpeningYourWorkspace")}
                  </p>
                  <Show when={isEditorSlow() || isSelectionStalled()}>
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => {
                        session.abort("frameReload");
                        setEditorPhase((p) =>
                          p.kind === "idle"
                            ? p
                            : { kind: "loading-frame", slow: false, reconnecting: false },
                        );
                        if (!ready()) reloadFrame();
                      }}
                    >
                      {t("common.retry")}
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          )}
        </Show>
        <Show when={preparingFiles()}>
          <div
            class="editor-source-status absolute end-3 bottom-3 px-3 py-2 rounded-xs bg-document-popover text-ink-muted text-sm max-w-[calc(100%-var(--space-6))]"
            role="status"
          >
            {t("workspace.ideOpeningWorkspace")}
            <Show when={filesWaited() >= 5_000}>
              <small aria-live="off">
                {" "}
                {t("workspace.ideWaitInStep", {
                  detail: sourceWaitDetailMessage(sourceState()),
                  elapsed: waitLabel(filesWaited()),
                })}
              </small>
            </Show>
          </div>
        </Show>
        <Show when={sourceState() === "paused" && availableSource() === props.workspaceID}>
          <div
            class="editor-source-status editor-paused-status static flex-none px-3 py-2 rounded-none bg-document-popover text-ink-muted text-sm max-w-none"
            role="status"
          >
            {t("workspace.idePausedNotice")}
          </div>
        </Show>
        <Show when={fileError()}>
          <div
            class="editor-recovery absolute start-3 bottom-3 max-w-[calc(100%-var(--space-6))] p-3 rounded-xs bg-document-popover text-ink-muted text-sm [&_p]:m-0 [&_p]:mb-2 [&_p]:[overflow-wrap:anywhere]"
            role="status"
          >
            <p>{fileError()}</p>
            <Show when={!startingSelection() && !sourceRecovering()}>
              <button type="button" class="quiet-button" onClick={() => void retrySource()}>
                {t("common.retry")}
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
