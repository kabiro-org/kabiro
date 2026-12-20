import { createMemo, createSignal, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { resolvedTheme } from "../../app/ui/theme";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import {
  ensurePersonalSource,
  ensureWorkspaceSource,
  getWorkspaceSource,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import { postIframeMessage, subscribeIframeMessages } from "../runtime/runtime-workspace-state";
import type { WorkspaceSourceView } from "./contracts";
import {
  type ActivityNavigationRequest,
  classifyWorkspaceSource,
  type DevelopmentPreviewMessage,
  developmentPreviewMessage,
  type EditorPhase,
  editorFrameOverlayMessage,
  handleEditorFrameMessage,
  type IDEThemePalette,
  SHARED_EDITOR_URL,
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
  const [editorPhase, setEditorPhase] = createSignal<EditorPhase>(
    (): EditorPhase =>
      props.projectID && props.allowed
        ? { kind: "loading-frame", slow: false, reconnecting: false }
        : { kind: "idle" },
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

  let frame: HTMLIFrameElement | undefined;
  let container: HTMLDivElement | undefined;
  let frameReloadNonce = 0;
  let lastSentThemeKey: string | undefined;
  let lastFocusedLogID: string | undefined;
  let lastNavID: string | undefined;
  let lastSourceRefreshKey: string | undefined;
  let recoveryAbort: AbortController | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const preparedProjects = new Set<string>();

  const sourceQuery = createLiveQuery<
    WorkspaceSourceView,
    { projectID: string; workspaceID: string }
  >({
    scope: () =>
      (props.active || editorPhase().kind !== "idle") &&
      props.allowed &&
      props.projectID &&
      props.workspaceID
        ? { projectID: props.projectID, workspaceID: props.workspaceID }
        : undefined,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "lifecycle",
      resourceId: projectID,
    }),
    staleCacheKey: ({ workspaceID }) => `workspace-source:${workspaceID}`,
    fetch: async ({ workspaceID }, signal) => {
      const source = await getWorkspaceSource({ ...(signal ? { signal } : {}), data: workspaceID });
      if (source.workspaceID !== workspaceID)
        throw new Error("File access returned a different Workspace. Nothing was selected.");
      return source;
    },
    fallbackError: "Workspace files are unavailable.",
    onSuccess: (source) => {
      setSourceActionError("");
      refreshRuntimeIfSourceChanged(source);
    },
  });

  const readSurfacePalette = (): IDEThemePalette => {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") return {};
    const styles = getComputedStyle(
      container?.closest<HTMLElement>("[data-background]") ?? document.documentElement,
    );
    const [accent, surfaceRGB] = [
      styles.getPropertyValue("--color-river-deep").trim(),
      styles.getPropertyValue("--surface-rgb").trim(),
    ];
    return { ...(accent ? { accent } : {}), ...(surfaceRGB ? { surfaceRGB } : {}) };
  };

  const buildFrameURL = (reload?: number, workspaceID?: string, projectID?: string): string => {
    const params = new URLSearchParams({ theme: untrack(resolvedTheme) });
    if (workspaceID) params.set("workspace", workspaceID);
    else if (projectID) params.set("project", projectID);
    const palette = readSurfacePalette();
    if (palette.accent) params.set("accent", palette.accent);
    if (palette.surfaceRGB) params.set("surface", palette.surfaceRGB);
    if (reload) params.set("reload", String(reload));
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
    const p = editorPhase();
    return p.kind === "ready" ? p.selectedWorkspaceID : undefined;
  };
  const sourceStatus = createMemo(() => {
    const d = sourceQuery.data();
    return classifyWorkspaceSource(d?.workspaceID === props.workspaceID ? d : undefined);
  });
  const availableSource = () => (sourceStatus().available ? props.workspaceID : undefined);
  const sourceState = () => sourceStatus().state;
  const fileError = () =>
    availableSource() === props.workspaceID && props.workspaceID
      ? ""
      : plainErrorMessage(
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
  const postToFrame = (payload: Record<string, unknown>, origin = editorOrigin()) =>
    postIframeMessage(frame, origin, payload);

  const refreshRuntimeIfSourceChanged = (source: WorkspaceSourceView) => {
    const s = classifyWorkspaceSource(source);
    const key = `${source.workspaceID}:${s.state ?? ""}:${s.available}`;
    if (key === lastSourceRefreshKey) return;
    const hadKey = lastSourceRefreshKey !== undefined;
    lastSourceRefreshKey = key;
    if (hadKey && untrack(ready) && untrack(selected) === source.workspaceID)
      postToFrame({ type: "kabiro:refresh-runtime" }, untrack(editorOrigin));
  };

  const pushTheme = () => {
    const origin = untrack(editorOrigin);
    if (!untrack(() => props.allowed) || !untrack(ready) || !origin) return;
    const theme = untrack(resolvedTheme);
    queueMicrotask(() => {
      const palette = readSurfacePalette();
      const key = `${theme}|${palette.accent ?? ""}|${palette.surfaceRGB ?? ""}`;
      if (key === lastSentThemeKey) return;
      lastSentThemeKey = key;
      postToFrame({ type: "kabiro:set-theme", theme, ...palette }, origin);
    });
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

  async function recoverWorkspaceSource(workspaceID: string) {
    if (!props.allowed || sourceRecovering()) return;
    recoveryAbort?.abort();
    const cancel = new AbortController();
    recoveryAbort = cancel;
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(150_000)]);
    setSourceRecovering(true);
    setSourceActionError("");
    try {
      const source = await ensureWorkspaceSource({ signal, data: workspaceID });
      signal.throwIfAborted();
      if (props.workspaceID !== workspaceID || !props.allowed) return;
      if (source.workspaceID !== workspaceID)
        throw new Error(
          "The file access check returned a different Workspace. Nothing was selected.",
        );
      sourceQuery.mutate(source);
      refreshRuntimeIfSourceChanged(source);
    } catch (cause) {
      if (!cancel.signal.aborted)
        setSourceActionError(
          signal.aborted
            ? "The file access check timed out. Keep your editor buffer; retry only checks the current Source."
            : cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "File access could not recover.",
        );
    } finally {
      if (recoveryAbort === cancel) {
        recoveryAbort = undefined;
        setSourceRecovering(false);
      }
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

  createChangeEffect(
    () => ({
      scope: sourceScope(),
      prepareProject:
        props.active && props.allowed && !props.preparingSelection && !props.workspaceID
          ? props.projectID
          : undefined,
      selection:
        props.allowed &&
        ready() &&
        props.workspaceID &&
        availableSource() === props.workspaceID &&
        selected() !== props.workspaceID &&
        editorOrigin()
          ? `${props.workspaceID}|${editorOrigin()}`
          : "",
      focusLogs:
        props.focusServiceLogs && props.allowed && props.active && ready() && editorOrigin()
          ? props.focusServiceLogs
          : undefined,
      nav:
        props.navigation &&
        props.allowed &&
        props.active &&
        ready() &&
        props.navigation.workspaceID === props.workspaceID &&
        selected() === props.workspaceID &&
        editorOrigin()
          ? props.navigation
          : undefined,
    }),
    (next, prev) => {
      if (prev && next.scope !== prev.scope) {
        recoveryAbort?.abort();
        recoveryAbort = undefined;
      }
      if (next.prepareProject && !preparedProjects.has(next.prepareProject)) {
        const pid = next.prepareProject;
        preparedProjects.add(pid);
        void ensurePersonalSource({ signal: AbortSignal.timeout(15_000), data: pid }).catch(() =>
          preparedProjects.delete(pid),
        );
      }
      let selectionRetry: ReturnType<typeof setTimeout> | undefined;
      if (next.selection) {
        const [workspaceID, origin] = next.selection.split("|");
        if (workspaceID && origin) {
          postToFrame({ type: "kabiro:select-workspace", workspaceID }, origin);
          selectionRetry = setTimeout(() => {
            if (untrack(selected) !== workspaceID && untrack(ready))
              postToFrame({ type: "kabiro:select-workspace", workspaceID }, origin);
          }, 1_200);
        }
      }
      if (next.focusLogs && lastFocusedLogID !== next.focusLogs.id) {
        lastFocusedLogID = next.focusLogs.id;
        postToFrame({
          type: "kabiro:focus-service-logs",
          ...(next.focusLogs.process ? { process: next.focusLogs.process } : {}),
        });
        props.onFocusServiceLogsHandled?.(next.focusLogs.id);
      }
      if (next.nav && lastNavID !== next.nav.id) {
        lastNavID = next.nav.id;
        postToFrame({ ...next.nav, type: "kabiro:open-activity" });
      }
      return selectionRetry !== undefined ? () => clearTimeout(selectionRetry) : undefined;
    },
  );

  onSettled(() => {
    const unsubscribe = subscribeIframeMessages(
      () => frame,
      () => editorOrigin(),
      (data) =>
        handleEditorFrameMessage(data, {
          workspaceID: props.workspaceID,
          selectedWorkspaceID: selected(),
          navigation: props.navigation,
          parsePreview: developmentPreviewMessage,
          onPreview: (p) => props.onDevelopmentPreview(p),
          onNavigationOutcome: (id, err) => props.onNavigationOutcome?.(id, err),
          onActiveFile: (wsID, path) => props.onActiveFile?.(wsID, path),
          onSubmitTicket: (wsID) => props.onSubmitTicket?.(wsID),
          onReady: () => {
            lastNavID = undefined;
            clearTimeout(reloadTimer);
            reloadTimer = undefined;
            setEditorPhase((p) =>
              p.kind === "idle"
                ? p
                : {
                    kind: "ready",
                    selectedWorkspaceID: p.kind === "ready" ? p.selectedWorkspaceID : undefined,
                  },
            );
            pushTheme();
          },
          onWorkspaceSelected: (id) => {
            setEditorPhase((p) => (p.kind === "ready" ? { ...p, selectedWorkspaceID: id } : p));
            if (id) {
              const s = sourceStatus();
              lastSourceRefreshKey = `${id}:${s.state ?? ""}:${s.available}`;
              postToFrame({ type: "kabiro:refresh-runtime" });
            }
          },
        }),
    );
    let observer: MutationObserver | undefined;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(pushTheme);
      observer.observe(
        container?.closest<HTMLElement>("[data-background]") ?? document.documentElement,
        { attributes: true, attributeFilter: ["data-background"] },
      );
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-background"],
      });
    }
    return () => {
      clearTimeout(reloadTimer);
      observer?.disconnect();
      unsubscribe();
      recoveryAbort?.abort();
    };
  });

  const effectivePhase = (): EditorPhase => {
    const p = editorPhase();
    return p.kind === "loading-frame" ? { ...p, slow: frameWaited() >= 30_000 } : p;
  };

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
                onError={() => {
                  clearTimeout(reloadTimer);
                  setEditorPhase((p) =>
                    p.kind === "loading-frame" ? { ...p, reconnecting: true } : p,
                  );
                  reloadTimer = setTimeout(() => {
                    reloadTimer = undefined;
                    setEditorPhase((p) =>
                      p.kind === "loading-frame" ? { ...p, reconnecting: false } : p,
                    );
                    if (!ready()) reloadFrame();
                  }, 1_500);
                }}
              />
              <Show when={!ready() || !props.workspaceID || selected() !== props.workspaceID}>
                <div
                  class="runtime-frame-state empty-workspace absolute inset-0 bg-document-popover text-ink-muted p-6"
                  role="status"
                >
                  <p>
                    {!ready()
                      ? editorFrameOverlayMessage(effectivePhase())
                      : t("workspace.ideOpeningYourWorkspace")}
                  </p>
                  <Show
                    when={
                      effectivePhase().kind === "loading-frame" &&
                      (effectivePhase() as { slow: boolean }).slow
                    }
                  >
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => {
                        clearTimeout(reloadTimer);
                        reloadTimer = undefined;
                        setEditorPhase((p) =>
                          p.kind === "idle"
                            ? p
                            : { kind: "loading-frame", slow: false, reconnecting: false },
                        );
                        reloadFrame();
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
