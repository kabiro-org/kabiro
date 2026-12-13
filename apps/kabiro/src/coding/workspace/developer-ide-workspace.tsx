import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { resolvedTheme } from "../../app/ui/theme";
import { createWaitElapsed, waitLabel } from "../../app/ui/wait-elapsed";
import {
  ensurePersonalSource,
  ensureWorkspaceSource,
  getWorkspaceSource,
} from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceSourceView } from "./contracts";
import { developerIDEOrigin } from "./developer-ide-origin";
import {
  createWaitTimers,
  scheduleWorkspaceSelectionHandshake,
  type WaitTimers,
} from "./ide-handshake";
import {
  type ActivityNavigationRequest,
  applySourceChecked,
  applySourceObserved,
  bindEditorWindowMessages,
  createDeveloperIDESession,
  type DeveloperIDESession,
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
  type SourcePhase,
  scheduleFrameReload,
  selectedSourcePreparation,
  sourceAccessMessage,
  sourceWaitDetailMessage,
  tolerant,
} from "./ide-messages";

const unavailableSource = (
  prev: SourcePhase,
  workspaceID: string | undefined,
  error: string,
  options?: { checks?: number; checkMessage?: string; preserveState?: boolean },
): SourcePhase => ({
  kind: "unavailable",
  ...(workspaceID !== undefined ? { workspaceID } : {}),
  ...(options?.preserveState ? { state: "state" in prev ? prev.state : undefined } : {}),
  error,
  checks: options?.checks ?? prev.checks,
  checkMessage: options?.checkMessage ?? prev.checkMessage,
});

function createDeveloperIDEActions(options: {
  session: DeveloperIDESession;
  props: {
    readonly projectID: string | undefined;
    readonly workspaceID: string | undefined;
    readonly allowed: boolean;
    readonly onRetrySelection?: (() => void) | undefined;
    readonly onStartSelection?: (() => Promise<void>) | undefined;
  };
  getSourcePhase: () => SourcePhase;
  setSourcePhase: (updater: (prev: SourcePhase) => SourcePhase) => void;
  ensureSource: (signal: AbortSignal, workspaceID: string) => Promise<WorkspaceSourceView>;
  onRetrySourceObservation: () => void;
}) {
  async function retrySource() {
    const workspaceID = options.props.workspaceID;
    if (!workspaceID) return options.props.onRetrySelection?.();
    if (!options.props.allowed || options.getSourcePhase().kind === "checking") return;
    const cancel = options.session.start("sourceRecovery");
    options.session.abort("sourceObservation");
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(150_000)]);
    const check = options.getSourcePhase().checks + 1;
    options.setSourcePhase((prev) => ({
      kind: "checking",
      workspaceID,
      state: "state" in prev ? prev.state : undefined,
      checks: check,
      checkMessage: t("workspace.ideSourceCheckRunning", { check }),
    }));
    try {
      const source = await options.ensureSource(signal, workspaceID);
      signal.throwIfAborted();
      if (options.props.workspaceID !== workspaceID || !options.props.allowed) return;
      if (source.workspaceID !== workspaceID)
        throw new Error(
          "The file access check returned a different Workspace. Nothing was selected.",
        );
      const next = applySourceChecked(workspaceID, source, check);
      options.setSourcePhase(() => next.phase);
      if (next.retryObservation) options.onRetrySourceObservation();
    } catch (cause) {
      if (!cancel.signal.aborted) {
        options.setSourcePhase((prev) =>
          unavailableSource(
            prev,
            workspaceID,
            signal.aborted
              ? "The file access check timed out. Keep your editor buffer; retry only checks the current Source."
              : cause instanceof Error
                ? plainErrorMessage(cause.message)
                : "File access could not recover.",
            {
              checks: check,
              checkMessage: `File access check ${check}: not confirmed. Keep your unsaved edits.`,
            },
          ),
        );
      }
    } finally {
      if (options.session.clearIfCurrent("sourceRecovery", cancel))
        options.setSourcePhase((prev) =>
          prev.kind === "checking"
            ? { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage }
            : prev,
        );
    }
  }

  async function startSelection() {
    const { onStartSelection: start, projectID, allowed, workspaceID } = options.props;
    if (!allowed || workspaceID || !start || options.getSourcePhase().kind === "starting-selection")
      return;
    options.setSourcePhase((prev) => ({
      kind: "starting-selection",
      checks: prev.checks,
      checkMessage: prev.checkMessage,
    }));
    try {
      await start();
    } catch (cause) {
      if (
        options.props.projectID === projectID &&
        options.props.onStartSelection === start &&
        !options.props.workspaceID
      )
        options.setSourcePhase((prev) =>
          unavailableSource(
            prev,
            undefined,
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "Workspace Start is unconfirmed. Check its recorded state before retrying.",
          ),
        );
    } finally {
      options.setSourcePhase((prev) =>
        prev.kind === "starting-selection"
          ? { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage }
          : prev,
      );
    }
  }

  return { retrySource, startSelection };
}

function syncSourceObservation(options: {
  workspaceID: string | undefined;
  allowed: boolean;
  session: DeveloperIDESession;
  timers: WaitTimers;
  read: (signal: AbortSignal, workspaceID: string) => Promise<WorkspaceSourceView>;
  setSourcePhase: (updater: (prev: SourcePhase) => SourcePhase) => void;
}) {
  const { workspaceID, allowed, session, timers, read, setSourcePhase } = options;
  const scopeChanged = session.syncSourceScope(workspaceID, allowed);
  if (scopeChanged) session.abort("sourceRecovery");
  if (!workspaceID || !allowed) {
    setSourcePhase((prev) =>
      scopeChanged
        ? { kind: "idle", checks: 0, checkMessage: "" }
        : { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage },
    );
    return;
  }
  setSourcePhase((prev) => ({
    kind: "observing",
    workspaceID,
    reconnecting: false,
    checks: scopeChanged ? 0 : prev.checks,
    checkMessage: scopeChanged ? "" : prev.checkMessage,
  }));
  const cancel = session.start("sourceObservation");
  const signal = cancel.signal;
  const onReconnecting = (reconnecting: boolean) =>
    setSourcePhase((prev) =>
      prev.kind === "observing" && prev.workspaceID === workspaceID
        ? { ...prev, reconnecting }
        : prev,
    );
  void (async () => {
    while (!signal.aborted) {
      const source: WorkspaceSourceView = await tolerant(
        signal,
        () => read(signal, workspaceID),
        onReconnecting,
        timers.outagePause,
      );
      if (signal.aborted) return;
      if (source.workspaceID !== workspaceID)
        throw new Error("File access returned a different Workspace. Nothing was selected.");
      let done = false;
      setSourcePhase((prev) => {
        const next = applySourceObserved(prev, workspaceID, source);
        done = next.done;
        return next.phase;
      });
      if (done) return;
      await timers.pause(signal);
    }
  })().catch((cause: unknown) => {
    if (!signal.aborted)
      setSourcePhase((prev) =>
        unavailableSource(
          prev,
          workspaceID,
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : "Workspace files are unavailable.",
          { preserveState: true },
        ),
      );
  });
  return () => session.abortIfCurrent("sourceObservation", cancel);
}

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
  const [editorPhase, setEditorPhase] = createSignal<EditorPhase>({ kind: "idle" });
  const [sourcePhase, setSourcePhase] = createSignal<SourcePhase>({
    kind: "idle",
    checks: 0,
    checkMessage: "",
  });
  const [frameReloadCount, setFrameReloadCount] = createSignal(0);
  const [sourceRetry, setSourceRetry] = createSignal(0);
  const [sourceAutoExhausted, setSourceAutoExhausted] = createSignal(false);
  const [surfaceVersion, setSurfaceVersion] = createSignal(0);
  const session = createDeveloperIDESession();
  const browserTimers = {
    setTimeout: (callback: () => void, milliseconds: number) => setTimeout(callback, milliseconds),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  const sourceTimers = createWaitTimers(browserTimers);
  let frame: HTMLIFrameElement | undefined;
  let container: HTMLDivElement | undefined;
  let frameReloadNonce = 0;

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

  const buildFrameURL = (baseURL: string, reload?: number): string => {
    const params = new URLSearchParams({ theme: untrack(resolvedTheme) });
    const palette = readSurfacePalette();
    if (palette.accent) params.set("accent", palette.accent);
    if (palette.surfaceRGB) params.set("surface", palette.surfaceRGB);
    if (reload) params.set("reload", String(reload));
    return `${baseURL}&${params.toString()}`;
  };

  createChangeEffect(
    () => props.active,
    (active) => {
      if (!active || typeof document === "undefined" || typeof MutationObserver === "undefined")
        return;
      const bgHost =
        container?.closest<HTMLElement>("[data-background]") ?? document.documentElement;
      const observer = new MutationObserver(() => setSurfaceVersion((value) => value + 1));
      observer.observe(bgHost, { attributes: true, attributeFilter: ["data-background"] });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-background"],
      });
      return () => observer.disconnect();
    },
  );

  const attached = () => editorPhase().kind !== "idle";
  const ready = () => editorPhase().kind === "ready";
  const selected = () => {
    const phase = editorPhase();
    return phase.kind === "ready" ? phase.selectedWorkspaceID : undefined;
  };
  const availableSource = () => {
    const phase = sourcePhase();
    return phase.kind === "available" ? phase.workspaceID : undefined;
  };
  const sourceState = () => {
    const phase = sourcePhase();
    return "state" in phase ? phase.state : undefined;
  };
  const fileError = () => {
    const phase = sourcePhase();
    return availableSource() === props.workspaceID && props.workspaceID
      ? ""
      : sourceAccessMessage(
          (phase.kind === "unavailable" ? phase.error : "") || props.preparationFailure || "",
        );
  };
  const preparingFiles = () =>
    !fileError() && ready() && (!props.workspaceID || selected() !== props.workspaceID);
  const filesWaited = createWaitElapsed(() =>
    preparingFiles() ? `${props.workspaceID ?? "selection"}:${sourceState() ?? ""}` : undefined,
  );
  const editorOrigin = () =>
    attached() ? developerIDEOrigin(window.location.origin, props.userID) : undefined;
  const sourceRecovering = () => sourcePhase().kind === "checking";
  const startingSelection = () => sourcePhase().kind === "starting-selection";

  const preparation = selectedSourcePreparation(async (projectID) => {
    await serverCall(
      ensurePersonalSource({ ...{ signal: AbortSignal.timeout(15_000) }, data: [projectID] }),
    );
  });
  const readSource = (signal: AbortSignal, id: string) =>
    serverCall(getWorkspaceSource({ ...{ signal }, data: [id] }));

  createChangeEffect(
    () => [props.projectID, props.allowed, props.preparingSelection] as const,
    ([projectID, allowed, preparingSelection]) => {
      preparation.select(allowed && !preparingSelection ? projectID : undefined);
    },
  );

  const { retrySource, startSelection } = createDeveloperIDEActions({
    session,
    props,
    getSourcePhase: sourcePhase,
    setSourcePhase,
    ensureSource: (signal, id) => serverCall(ensureWorkspaceSource({ ...{ signal }, data: [id] })),
    onRetrySourceObservation: () => setSourceRetry((value) => value + 1),
  });

  createEffect(
    () => (editorPhase().kind === "loading-frame" ? frameReloadCount() : undefined),
    (loadingKey) => {
      if (loadingKey === undefined) return;
      const setSlow = (slow: boolean) =>
        setEditorPhase((prev) =>
          prev.kind === "loading-frame" && prev.slow !== slow ? { ...prev, slow } : prev,
        );
      setSlow(false);
      const timer = setTimeout(() => setSlow(true), 30_000);
      return () => clearTimeout(timer);
    },
  );

  createEffect(sourceState, () => {
    sourceTimers.resetBackoff?.();
  });

  createChangeEffect(
    () => [props.projectID, props.allowed] as const,
    ([projectID, allowed]) => {
      if (!projectID || !allowed) {
        session.abort("frameReload");
        setEditorPhase({ kind: "idle" });
        return;
      }
      setEditorPhase((prev) =>
        prev.kind === "idle" ? { kind: "loading-frame", slow: false, reconnecting: false } : prev,
      );
    },
  );

  createChangeEffect(
    () => [props.workspaceID, props.allowed, sourceRetry()] as const,
    ([workspaceID, allowed]) =>
      syncSourceObservation({
        workspaceID,
        allowed,
        session,
        timers: sourceTimers,
        read: readSource,
        setSourcePhase,
      }),
  );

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
      if (workspaceID && selectedID === workspaceID) {
        return;
      }
      if (!allowed || !editorReady || !workspaceID || sourceID !== workspaceID || !origin) {
        return;
      }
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
        // Never kill and reload the entire Theia shell automatically on a slow attach; send one
        // final selection attempt and surface the explicit Retry button so the user is never trapped.
        onStalled: () => {
          sendSelection();
          setStalled(true);
        },
      });
    },
  );

  createChangeEffect(
    () =>
      [
        props.allowed,
        ready(),
        editorOrigin(),
        resolvedTheme(),
        surfaceVersion(),
        props.active,
      ] as const,
    ([allowed, editorReady, origin, theme]) => {
      // Read on the next microtask so CSS variables for the new theme/artwork have settled;
      // Theia's kabiro-chrome enforces the theme on workbench hydration via onDidColorThemeChange.
      queueMicrotask(() =>
        postThemePreference(frame, origin, allowed, editorReady, theme, readSurfacePalette()),
      );
    },
  );

  let lastFocusedLogID: string | undefined;
  createChangeEffect(
    () => [props.focusServiceLogs, props.allowed, props.active, ready(), editorOrigin()] as const,
    ([request, allowed, active, editorReady, origin]) => {
      if (!request || !allowed || !active || !editorReady || !origin) return;
      if (lastFocusedLogID === request.id) return;
      lastFocusedLogID = request.id;
      postServiceLogsFocus(frame, origin, allowed, editorReady, request.process);
      props.onFocusServiceLogsHandled?.(request.id);
    },
  );

  createChangeEffect(
    () =>
      [
        props.navigation,
        props.workspaceID,
        props.allowed,
        props.active,
        selected(),
        ready(),
        editorOrigin(),
      ] as const,
    ([target, workspaceID, allowed, active, selectedID, editorReady, origin]) => {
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
  onCleanup(() => {
    unbindMessages();
    preparation.close();
    session.abortAll();
  });

  const reloadFrame = () => {
    if (!ready() && frame && attached()) {
      const next = ++frameReloadNonce;
      setFrameReloadCount(next);
      frame.src = buildFrameURL(SHARED_EDITOR_URL, next);
    }
  };

  const isEditorSlow = () => {
    const phase = editorPhase();
    return phase.kind === "loading-frame" && phase.slow;
  };
  const isSelectionStalled = () => {
    const phase = editorPhase();
    return phase.kind === "ready" && Boolean(phase.selectionStalled);
  };
  // Keep the clean Kabiro overlay until both Theia is ready and the requested workspace root has
  // resolved so users never see Theia's blank .theia-preload spinner.
  const ideOverlayActive = () =>
    !ready() || (ready() && Boolean(props.workspaceID) && selected() !== props.workspaceID);
  const [ideOverlayMounted, setIdeOverlayMounted] = createSignal(untrack(ideOverlayActive));
  createEffect(ideOverlayActive, (active) => {
    if (active) {
      setIdeOverlayMounted(true);
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setIdeOverlayMounted(false), reducedMotion ? 1 : 140);
    return () => clearTimeout(timer);
  });

  const retryEditorManually = () => {
    session.abort("frameReload");
    setEditorPhase((prev) =>
      prev.kind === "idle" ? prev : { kind: "loading-frame", slow: false, reconnecting: false },
    );
    reloadFrame();
  };

  const retrySourceManually = () => {
    sourceBackoffMS = 1_000;
    sourceAutoAttempts = 0;
    setSourceAutoExhausted(false);
    if (!props.workspaceID && props.onRetrySelection) props.onRetrySelection();
    else if (!props.workspaceID && props.onStartSelection) void startSelection();
    else void retrySource();
  };

  // Automatically recover transient file access failures with bounded backoff while visible.
  let sourceBackoffMS = 1_000;
  let sourceAutoAttempts = 0;
  createChangeEffect(
    () => [props.workspaceID, props.allowed] as const,
    () => {
      sourceBackoffMS = 1_000;
      sourceAutoAttempts = 0;
      setSourceAutoExhausted(false);
    },
  );
  createChangeEffect(
    () =>
      [
        availableSource(),
        fileError(),
        props.workspaceID,
        props.allowed,
        props.active,
        sourceRecovering(),
        startingSelection(),
      ] as const,
    ([available, err, workspaceID, allowed, active, recovering, starting]) => {
      if (workspaceID && available === workspaceID) {
        sourceBackoffMS = 1_000;
        sourceAutoAttempts = 0;
        setSourceAutoExhausted(false);
        return;
      }
      if (!active || !allowed || !err || recovering || starting) return;
      if (sourceAutoAttempts >= 4) {
        setSourceAutoExhausted(true);
        return;
      }
      const delay = sourceBackoffMS;
      sourceBackoffMS = Math.min(sourceBackoffMS * 2, 15_000);
      sourceAutoAttempts++;
      const timer = setTimeout(() => {
        if (!workspaceID && props.onRetrySelection) props.onRetrySelection();
        else if (!workspaceID && props.onStartSelection) void startSelection();
        else void retrySource();
      }, delay);
      return () => clearTimeout(timer);
    },
  );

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
          when={attached()}
          fallback={
            <div class="empty-workspace" role="status">
              <p>{t("workspace.idePreparingEditor")}</p>
            </div>
          }
        >
          <div
            class="runtime-frame relative flex flex-1 min-w-0 min-h-0"
            inert={!ready()}
            aria-busy={!ready() ? "true" : "false"}
          >
            <iframe
              class="w-full min-w-0 h-full min-h-0 flex-1 border-0 bg-transparent [&[inert]]:invisible"
              title={t("workspace.ideTitle")}
              ref={frame}
              src={buildFrameURL(SHARED_EDITOR_URL)}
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
                    ? editorFrameOverlayMessage(editorPhase())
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
        <Show when={sourceAutoExhausted() && fileError()}>
          <div
            class="editor-recovery absolute start-3 bottom-3 max-w-[calc(100%-var(--space-6))] p-3 rounded-xs bg-document-popover text-ink-muted text-sm [&_p]:m-0 [&_p]:mb-2 [&_p]:[overflow-wrap:anywhere]"
            role="status"
          >
            <p>{fileError()}</p>
            <Show when={!startingSelection() && !sourceRecovering()}>
              <button type="button" class="quiet-button" onClick={retrySourceManually}>
                {t("common.retry")}
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
