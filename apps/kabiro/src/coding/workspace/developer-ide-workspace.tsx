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
import type { WorkspaceSourceView } from "./contracts";
import { developerIDEOrigin } from "./developer-ide-origin";
import { scheduleWorkspaceSelectionHandshake } from "./ide-handshake";
import {
  type ActivityNavigationRequest,
  bindEditorWindowMessages,
  classifyWorkspaceSource,
  createDeveloperIDESession,
  type DevelopmentPreviewMessage,
  developmentPreviewMessage,
  type EditorPhase,
  editorFrameOverlayMessage,
  type IDEThemePalette,
  postActivityNavigation,
  postServiceLogsFocus,
  postThemePreference,
  postWorkspaceSelection,
  SHARED_EDITOR_URL,
  scheduleFrameReload,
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
  const browserTimers = {
    setTimeout: (callback: () => void, milliseconds: number) => setTimeout(callback, milliseconds),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  let frame: HTMLIFrameElement | undefined;
  let container: HTMLDivElement | undefined;
  let frameReloadNonce = 0;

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
    return {
      ...(accent ? { accent } : {}),
      ...(surfaceRGB ? { surfaceRGB } : {}),
    };
  };

  const buildFrameURL = (baseURL: string, reload?: number, workspaceID?: string): string => {
    const params = new URLSearchParams({ theme: untrack(resolvedTheme) });
    if (workspaceID) params.set("workspace", workspaceID);
    const palette = readSurfacePalette();
    if (palette.accent) params.set("accent", palette.accent);
    if (palette.surfaceRGB) params.set("surface", palette.surfaceRGB);
    if (reload) params.set("reload", String(reload));
    return `${baseURL}&${params.toString()}`;
  };

  const attached = createMemo(() => editorPhase().kind !== "idle");
  // Capture the initial iframe URL once per attach cycle so reactive updates never reload Theia.
  const initialFrameSrc = createMemo(() =>
    attached()
      ? buildFrameURL(
          SHARED_EDITOR_URL,
          undefined,
          untrack(() => props.workspaceID),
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

  const preparation = selectedSourcePreparation(async (projectID) => {
    await ensurePersonalSource({ ...{ signal: AbortSignal.timeout(15_000) }, data: [projectID] });
  });

  // Effect 1: Project/workspace lifecycle (source admission + aborting stale recovery/reload).
  createChangeEffect(
    () => [props.projectID, props.workspaceID, props.allowed, props.preparingSelection] as const,
    ([projectID, workspaceID, allowed, preparingSelection], prev) => {
      if (!prev || prev[1] !== workspaceID || prev[2] !== allowed) session.abort("sourceRecovery");
      if (!projectID || !allowed) session.abort("frameReload");
      preparation.select(allowed && !preparingSelection ? projectID : undefined);
    },
  );

  async function startSelection() {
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

  async function retryWorkspaceSource(workspaceID: string) {
    if (!props.allowed || sourceRecovering()) return;
    const cancel = session.start("sourceRecovery");
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(150_000)]);
    setSourceRecovering(true);
    setSourceActionError("");
    try {
      const source = await ensureWorkspaceSource({ ...{ signal }, data: [workspaceID] });
      signal.throwIfAborted();
      if (props.workspaceID !== workspaceID || !props.allowed) return;
      if (source.workspaceID !== workspaceID)
        throw new Error(
          "The file access check returned a different Workspace. Nothing was selected.",
        );
      sourceQuery.mutate(source);
    } catch (cause) {
      if (cancel.signal.aborted) return;
      const message = signal.aborted
        ? "The file access check timed out. Keep your editor buffer; retry only checks the current Source."
        : cause instanceof Error
          ? plainErrorMessage(cause.message)
          : "File access could not recover.";
      setSourceActionError(message);
    } finally {
      if (session.clearIfCurrent("sourceRecovery", cancel)) setSourceRecovering(false);
    }
  }

  function retrySource() {
    if (props.workspaceID) return retryWorkspaceSource(props.workspaceID);
    if (props.onRetrySelection) return props.onRetrySelection();
    if (props.onStartSelection) return startSelection();
  }

  // Effect 2: Workspace selection handshake with stalled-frame recovery.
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
        setEditorPhase((prev) =>
          prev.kind === "ready" && Boolean(prev.selectionStalled) !== stalled
            ? { ...prev, selectionStalled: stalled }
            : prev,
        );
      setStalled(false);
      if (workspaceID && selectedID === workspaceID) return;
      if (!allowed || !editorReady || !workspaceID || sourceID !== workspaceID || !origin) return;
      const sendSelection = () =>
        postWorkspaceSelection(
          frame,
          origin,
          true,
          allowed,
          editorReady,
          workspaceID,
          sourceID,
          selected(),
        );
      return scheduleWorkspaceSelectionHandshake({
        timers: browserTimers,
        send: sendSelection,
        onStalled: () => {
          if (!selected() && frame && attached() && frameReloadNonce === 0) {
            const next = ++frameReloadNonce;
            setFrameReloadCount(next);
            setEditorPhase({ kind: "loading-frame", slow: false, reconnecting: false });
            frame.src = buildFrameURL(SHARED_EDITOR_URL, next, workspaceID);
            return;
          }
          sendSelection();
          setStalled(true);
        },
      });
    },
  );

  const syncThemeToFrame = () => {
    const allowed = untrack(() => props.allowed);
    const editorReady = untrack(ready);
    const origin = untrack(editorOrigin);
    const theme = untrack(resolvedTheme);
    queueMicrotask(() =>
      postThemePreference(frame, origin, allowed, editorReady, theme, readSurfacePalette()),
    );
  };

  // Effect 3: Push theme preferences and SSE workspace-source refreshes into Theia.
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
      ] as const,
    ([allowed, editorReady, origin, theme, active, selectedID, state, avail], prev) => {
      if (
        !prev ||
        prev[0] !== allowed ||
        prev[1] !== editorReady ||
        prev[2] !== origin ||
        prev[3] !== theme ||
        prev[4] !== active
      ) {
        queueMicrotask(() =>
          postThemePreference(frame, origin, allowed, editorReady, theme, readSurfacePalette()),
        );
      }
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
      ) {
        frame?.contentWindow?.postMessage({ type: "kabiro:refresh-runtime" }, origin);
      }
    },
  );

  // Effect 4: Dispatch ID-deduplicated IDE commands (service logs focus & activity navigation).
  let lastFocusedLogID: string | undefined;
  createChangeEffect(
    () =>
      [
        props.focusServiceLogs,
        props.navigation,
        props.workspaceID,
        props.allowed,
        props.active,
        selected(),
        ready(),
        editorOrigin(),
      ] as const,
    ([focusLogs, target, workspaceID, allowed, active, selectedID, editorReady, origin]) => {
      if (
        focusLogs &&
        allowed &&
        active &&
        editorReady &&
        origin &&
        lastFocusedLogID !== focusLogs.id
      ) {
        lastFocusedLogID = focusLogs.id;
        postServiceLogsFocus(frame, origin, allowed, editorReady, focusLogs.process);
        props.onFocusServiceLogsHandled?.(focusLogs.id);
      }
      postActivityNavigation(
        frame,
        origin,
        active,
        allowed,
        editorReady,
        workspaceID,
        selectedID,
        target,
        session,
      );
    },
  );

  onSettled(() => {
    const unbindMessages = bindEditorWindowMessages({
      props,
      frame: () => frame,
      origin: editorOrigin,
      selectedWorkspaceID: selected,
      session,
      parsePreview: (raw) => developmentPreviewMessage(raw),
      onReady: () =>
        setEditorPhase((prev) =>
          prev.kind === "idle"
            ? prev
            : {
                kind: "ready",
                selectedWorkspaceID: prev.kind === "ready" ? prev.selectedWorkspaceID : undefined,
              },
        ),
      onWorkspaceSelected: (id) =>
        setEditorPhase((prev) =>
          prev.kind === "ready"
            ? { ...prev, selectedWorkspaceID: id, selectionStalled: false }
            : prev,
        ),
    });
    let observer: MutationObserver | undefined;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
      const bgHost =
        container?.closest<HTMLElement>("[data-background]") ?? document.documentElement;
      observer = new MutationObserver(() => {
        if (untrack(() => props.active)) syncThemeToFrame();
      });
      observer.observe(bgHost, { attributes: true, attributeFilter: ["data-background"] });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-background"],
      });
    }
    return () => {
      observer?.disconnect();
      unbindMessages();
      preparation.close();
      session.abortAll();
    };
  });

  const reloadFrame = () => {
    if (!ready() && frame && attached()) {
      const next = ++frameReloadNonce;
      setFrameReloadCount(next);
      frame.src = buildFrameURL(
        SHARED_EDITOR_URL,
        next,
        untrack(() => props.workspaceID),
      );
    }
  };

  const isEditorSlow = () => editorPhase().kind === "loading-frame" && frameWaited() >= 30_000;
  const effectivePhase = (): EditorPhase => {
    const phase = editorPhase();
    return phase.kind === "loading-frame" ? { ...phase, slow: frameWaited() >= 30_000 } : phase;
  };
  const isSelectionStalled = () => {
    const phase = editorPhase();
    return phase.kind === "ready" && Boolean(phase.selectionStalled);
  };
  // Keep the clean Kabiro overlay until both Theia is ready and the requested workspace root has
  // resolved so users never see Theia's blank .theia-preload spinner.
  const ideOverlayActive = () => !ready() || !props.workspaceID || selected() !== props.workspaceID;
  const ideOverlayMounted = createSettledMount(ideOverlayActive);

  const retryEditorManually = () => {
    session.abort("frameReload");
    setEditorPhase((prev) =>
      prev.kind === "idle" ? prev : { kind: "loading-frame", slow: false, reconnecting: false },
    );
    reloadFrame();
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
                onError={() =>
                  scheduleFrameReload({
                    session,
                    timers: browserTimers,
                    onReconnecting: (reconnecting) =>
                      setEditorPhase((prev) =>
                        prev.kind === "loading-frame" ? { ...prev, reconnecting } : prev,
                      ),
                    reloadFrame,
                  })
                }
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
                    <button type="button" class="quiet-button" onClick={retryEditorManually}>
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
