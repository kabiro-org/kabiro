import type { DeveloperIDEState, WorkspaceSourceState } from "#domain/workspace";
import { t } from "../../app/i18n/client";
import { isUnreachable, plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceSourceView } from "./contracts";

export type DevelopmentPreviewMessage = {
  type: "kabiro:open-development-preview";
  attemptID: string;
  workspaceID: string;
  process: string;
  label: string;
};

export type ActivityNavigationRequest = {
  id: string;
  workspaceID: string;
  path: string;
  kind: "file" | "diff" | "follow";
  line?: number;
  diff?: string;
  truncated?: boolean;
};

export function developmentPreviewMessage(value: unknown): DevelopmentPreviewMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Partial<DevelopmentPreviewMessage>;
  if (
    candidate.type !== "kabiro:open-development-preview" ||
    typeof candidate.attemptID !== "string" ||
    !/^[0-9a-f-]{36}$/.test(candidate.attemptID) ||
    typeof candidate.workspaceID !== "string" ||
    !/^[0-9a-f-]{36}$/.test(candidate.workspaceID) ||
    typeof candidate.process !== "string" ||
    !/^app(?:-[a-z][a-z0-9-]{0,26})?$/.test(candidate.process) ||
    typeof candidate.label !== "string" ||
    candidate.label.trim() !== candidate.label ||
    candidate.label.length < 1 ||
    candidate.label.length > 64
  ) {
    return undefined;
  }
  return candidate as DevelopmentPreviewMessage;
}

/** Coalesce Project browsing into one source admission and one latest selection. */
export function selectedSourcePreparation(
  ensure: (projectID: string) => Promise<void>,
  delayMS = 750,
) {
  let selected: string | undefined;
  let pending: string | undefined;
  let running = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const drain = async () => {
    timer = undefined;
    if (running || closed || !pending) return;
    const projectID = pending;
    pending = undefined;
    running = true;
    try {
      // Admission is bounded by its caller. Cancelling a browser request cannot
      // undo persisted server intent, so never start competing admissions.
      await ensure(projectID);
    } catch {
      // Explicit IDE opening remains the visible, retryable command path.
    } finally {
      running = false;
      if (!closed && pending && pending === selected) schedule();
    }
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => void drain(), delayMS);
  };
  return {
    select(projectID: string | undefined) {
      if (closed || projectID === selected) return;
      selected = projectID;
      pending = projectID;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (!running && pending) schedule();
    },
    close() {
      closed = true;
      pending = undefined;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

type EditorAttachment = { epoch: number; url: string };

export type EditorPhase =
  | {
      kind: "preparing";
      attachment?: EditorAttachment | undefined;
      state?: DeveloperIDEState | undefined;
      reconnecting: boolean;
    }
  | {
      kind: "loading-frame";
      attachment: EditorAttachment;
      state?: DeveloperIDEState | undefined;
      slow: boolean;
      reconnecting: boolean;
    }
  | {
      kind: "ready";
      attachment: EditorAttachment;
      selectedWorkspaceID?: string | undefined;
      state?: DeveloperIDEState | undefined;
    }
  | {
      kind: "failed";
      attachment?: EditorAttachment | undefined;
      state?: DeveloperIDEState | undefined;
      message: string;
      wasReady?: boolean | undefined;
      selectedWorkspaceID?: string | undefined;
    };

export const TERMINAL_STATES = new Set(["failed", "stopped", "stop-intended"]);

export function initialEditorPhase(): EditorPhase {
  return { kind: "preparing", reconnecting: false };
}

export function resetEditorForScopeChange(prev: EditorPhase): EditorPhase {
  if (prev.kind === "loading-frame" || prev.kind === "preparing")
    return { ...prev, state: undefined, reconnecting: false };
  return { ...prev, state: undefined };
}

export function resumeEditorFromFailure(prev: EditorPhase): EditorPhase {
  if (prev.kind !== "failed") return prev;
  if (prev.wasReady && prev.attachment)
    return {
      kind: "ready",
      attachment: prev.attachment,
      selectedWorkspaceID: prev.selectedWorkspaceID,
      state: prev.state,
    };
  return prev.attachment
    ? {
        kind: "loading-frame",
        attachment: prev.attachment,
        state: prev.state,
        slow: false,
        reconnecting: false,
      }
    : { kind: "preparing", state: prev.state, reconnecting: false };
}

export function markEditorFailed(prev: EditorPhase, message: string): EditorPhase {
  return {
    kind: "failed",
    attachment: prev.attachment,
    state: prev.state,
    message,
    wasReady: prev.kind === "ready" || (prev.kind === "failed" && prev.wasReady),
    selectedWorkspaceID:
      prev.kind === "ready" || prev.kind === "failed" ? prev.selectedWorkspaceID : undefined,
  };
}

export function markEditorReadyMessage(prev: EditorPhase): EditorPhase {
  return prev.attachment
    ? {
        kind: "ready",
        attachment: prev.attachment,
        state: prev.state,
        selectedWorkspaceID: prev.kind === "ready" ? prev.selectedWorkspaceID : undefined,
      }
    : prev;
}

export function markEditorWorkspaceSelected(
  prev: EditorPhase,
  workspaceID: string | undefined,
): EditorPhase {
  return prev.kind === "ready" ? { ...prev, selectedWorkspaceID: workspaceID } : prev;
}

export function markEditorRestartFailed(prev: EditorPhase, message: string): EditorPhase {
  return { kind: "failed", attachment: prev.attachment, state: prev.state, message };
}

export function setEditorReconnectingPhase(prev: EditorPhase, reconnecting: boolean): EditorPhase {
  return prev.kind === "preparing" || prev.kind === "loading-frame"
    ? { ...prev, reconnecting }
    : prev;
}

export function setEditorFrameReconnecting(prev: EditorPhase, reconnecting: boolean): EditorPhase {
  return prev.kind === "loading-frame" ? { ...prev, reconnecting } : prev;
}

export function setEditorSlowPhase(prev: EditorPhase, slow: boolean): EditorPhase {
  return prev.kind === "loading-frame" && prev.slow !== slow ? { ...prev, slow } : prev;
}

export function applyEditorObservedReady(
  prev: EditorPhase,
  epoch: number,
  state: DeveloperIDEState,
): { phase: EditorPhase; changedEpoch: boolean } {
  if (prev.attachment?.epoch === epoch) {
    return {
      changedEpoch: false,
      phase:
        prev.kind === "preparing"
          ? {
              kind: "loading-frame",
              attachment: prev.attachment,
              state,
              slow: false,
              reconnecting: false,
            }
          : { ...prev, state },
    };
  }
  return {
    changedEpoch: true,
    phase: {
      kind: "loading-frame",
      attachment: {
        epoch,
        url: `/api/developer-ide/access?embed=1&epoch=${epoch}`,
      },
      state,
      slow: false,
      reconnecting: false,
    },
  };
}

export function applyEditorObservedState(prev: EditorPhase, state: DeveloperIDEState): EditorPhase {
  return { ...prev, state };
}

export function editorSelectedWorkspace(phase: EditorPhase): string | undefined {
  return phase.kind === "ready" ? phase.selectedWorkspaceID : undefined;
}

export function editorErrorMessage(phase: EditorPhase): string {
  return phase.kind === "failed" ? phase.message : "";
}

export function editorPlaceholderMessage(phase: EditorPhase): string {
  if (phase.kind === "failed") return phase.message;
  if ((phase.kind === "preparing" || phase.kind === "loading-frame") && phase.reconnecting)
    return t("workspace.ideReconnectingShort");
  return t("workspace.idePreparingEditor");
}

export function editorFrameOverlayMessage(phase: EditorPhase): string {
  if (phase.kind === "failed") return phase.message;
  if ((phase.kind === "preparing" || phase.kind === "loading-frame") && phase.reconnecting)
    return t("workspace.ideReconnectingShort");
  if (phase.kind === "loading-frame" && phase.slow) return t("workspace.ideEditorStillOpening");
  return t("workspace.ideOpeningEditor");
}

export async function tolerant<T>(
  signal: AbortSignal,
  call: () => Promise<T>,
  onReconnecting: (value: boolean) => void,
  wait: (signal: AbortSignal) => Promise<void>,
): Promise<T> {
  const started = performance.now();
  for (;;) {
    try {
      const value = await call();
      onReconnecting(false);
      return value;
    } catch (cause) {
      if (!isUnreachable(cause) || signal.aborted || performance.now() - started > 60_000) {
        onReconnecting(false);
        throw cause;
      }
      onReconnecting(true);
      await wait(signal);
    }
  }
}

export type SourcePhase =
  | { kind: "idle"; checks: number; checkMessage: string }
  | { kind: "starting-selection"; checks: number; checkMessage: string }
  | {
      kind: "observing";
      workspaceID: string;
      state?: WorkspaceSourceState | undefined;
      reconnecting: boolean;
      checks: number;
      checkMessage: string;
    }
  | {
      kind: "checking";
      workspaceID: string;
      state?: WorkspaceSourceState | undefined;
      checks: number;
      checkMessage: string;
    }
  | {
      kind: "available";
      workspaceID: string;
      state: WorkspaceSourceState;
      checks: number;
      checkMessage: string;
    }
  | {
      kind: "unavailable";
      workspaceID?: string | undefined;
      state?: WorkspaceSourceState | undefined;
      error: string;
      checks: number;
      checkMessage: string;
    };

export function initialSourcePhase(): SourcePhase {
  return { kind: "idle", checks: 0, checkMessage: "" };
}

export function resetSourceToIdle(prev: SourcePhase, resetChecks: boolean): SourcePhase {
  return resetChecks
    ? { kind: "idle", checks: 0, checkMessage: "" }
    : { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage };
}

export function beginSourceObservation(
  prev: SourcePhase,
  workspaceID: string,
  resetChecks: boolean,
): SourcePhase {
  return {
    kind: "observing",
    workspaceID,
    reconnecting: false,
    checks: resetChecks ? 0 : prev.checks,
    checkMessage: resetChecks ? "" : prev.checkMessage,
  };
}

export function setSourceReconnectingPhase(
  prev: SourcePhase,
  workspaceID: string,
  reconnecting: boolean,
): SourcePhase {
  return prev.kind === "observing" && prev.workspaceID === workspaceID
    ? { ...prev, reconnecting }
    : prev;
}

export function beginSourceCheck(
  prev: SourcePhase,
  workspaceID: string,
  check: number,
): SourcePhase {
  return {
    kind: "checking",
    workspaceID,
    state: "state" in prev ? prev.state : undefined,
    checks: check,
    checkMessage: t("workspace.ideSourceCheckRunning", { check }),
  };
}

export function finishSourceCheck(prev: SourcePhase): SourcePhase {
  return prev.kind === "checking"
    ? { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage }
    : prev;
}

export function applySourceObserved(
  prev: SourcePhase,
  workspaceID: string,
  source: WorkspaceSourceView,
): { phase: SourcePhase; done: boolean } {
  // A paused Source retains this Workspace's files in its original Actor.
  // Select it now; only current-file requests may demand a native wake.
  if ((source.state === "ready" || source.state === "paused") && !source.failure) {
    return {
      done: true,
      phase: {
        kind: "available",
        workspaceID,
        state: source.state,
        checks: prev.checks,
        checkMessage: "",
      },
    };
  }
  if (TERMINAL_STATES.has(source.state)) {
    return {
      done: true,
      phase: {
        kind: "unavailable",
        workspaceID,
        state: source.state,
        error: plainErrorMessage(source.failure ?? t("workspace.ideSourceStopped")),
        checks: prev.checks,
        checkMessage: prev.checkMessage,
      },
    };
  }
  // An unavailable owner needs an explicit check, not repeated polling
  // presented as preparation or a silent attempt to change its writer.
  if (source.failure) {
    return {
      done: true,
      phase: {
        kind: "unavailable",
        workspaceID,
        state: source.state,
        error: plainErrorMessage(source.failure),
        checks: prev.checks,
        checkMessage: prev.checkMessage,
      },
    };
  }
  return {
    done: false,
    phase: {
      kind: "observing",
      workspaceID,
      state: source.state,
      reconnecting: false,
      checks: prev.checks,
      checkMessage: prev.checkMessage,
    },
  };
}

export function applySourceChecked(
  workspaceID: string,
  source: WorkspaceSourceView,
  check: number,
): { phase: SourcePhase; retryObservation: boolean } {
  if ((source.state === "ready" || source.state === "paused") && !source.failure) {
    return {
      retryObservation: false,
      phase: {
        kind: "available",
        workspaceID,
        state: source.state,
        checks: check,
        checkMessage: "",
      },
    };
  }
  const checkMessage = t("workspace.ideSourceCheckUnavailable", { check });
  const error =
    plainErrorMessage(source.failure ?? "") ||
    (TERMINAL_STATES.has(source.state) ? t("workspace.ideSourceStoppedOrFailed") : "");
  if (error) {
    return {
      retryObservation: false,
      phase: {
        kind: "unavailable",
        workspaceID,
        state: source.state,
        error,
        checks: check,
        checkMessage,
      },
    };
  }
  return {
    retryObservation: true,
    phase: {
      kind: "observing",
      workspaceID,
      state: source.state,
      reconnecting: false,
      checks: check,
      checkMessage,
    },
  };
}

export function markSourceUnavailable(
  prev: SourcePhase,
  workspaceID: string | undefined,
  error: string,
  options?: { checks?: number; checkMessage?: string; preserveState?: boolean },
): SourcePhase {
  return {
    kind: "unavailable",
    ...(workspaceID !== undefined ? { workspaceID } : {}),
    ...(options?.preserveState ? { state: "state" in prev ? prev.state : undefined } : {}),
    error,
    checks: options?.checks ?? prev.checks,
    checkMessage: options?.checkMessage ?? prev.checkMessage,
  };
}

export function beginStartingSelection(prev: SourcePhase): SourcePhase {
  return { kind: "starting-selection", checks: prev.checks, checkMessage: prev.checkMessage };
}

export function finishStartingSelection(prev: SourcePhase): SourcePhase {
  return prev.kind === "starting-selection"
    ? { kind: "idle", checks: prev.checks, checkMessage: prev.checkMessage }
    : prev;
}

export function sourceAvailableWorkspace(phase: SourcePhase): string | undefined {
  return phase.kind === "available" ? phase.workspaceID : undefined;
}

export function sourceObservedState(phase: SourcePhase): WorkspaceSourceState | undefined {
  return "state" in phase ? phase.state : undefined;
}

export function sourceErrorMessage(phase: SourcePhase): string {
  return phase.kind === "unavailable" ? phase.error : "";
}

export function sourceWaitDetailMessage(state: WorkspaceSourceState | undefined): string {
  if (state === "paused") return t("workspace.ideSourceWaitPaused");
  if (state === "ready") return t("workspace.ideSourceWaitReady");
  if (state === "preparing" || state === "create-intended")
    return t("workspace.ideSourceWaitPreparing");
  return t("workspace.ideSourceWaitChecking");
}

export function sourceAccessMessage(message: string) {
  const plain = plainErrorMessage(message);
  return plain ===
    "The current Source owner is frozen or unavailable. Compute was not started; keep your editor buffer."
    ? "File access is not ready. The Workspace may still be starting or reconnecting. Keep your unsaved edits."
    : plain;
}

type AbortSlot = "sourceRecovery" | "sourceObservation" | "frameReload";

const POLL_BACKOFF_STEPS_MS = [250, 500, 1_000, 1_500] as const;

export type WaitTimers = {
  pause(signal: AbortSignal): Promise<void>;
  outagePause(signal: AbortSignal): Promise<void>;
  resetBackoff?(): void;
};

export type TimerAPI = {
  setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
};

export function createWaitTimers(
  timers: TimerAPI = {
    setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  },
): WaitTimers {
  const { setTimeout: schedule, clearTimeout: cancel } = timers;
  const backoffBySignal = new WeakMap<AbortSignal, { epoch: number; step: number }>();
  let backoffEpoch = 0;
  return {
    resetBackoff() {
      backoffEpoch++;
    },
    pause(signal) {
      const current = backoffBySignal.get(signal);
      const stepIndex = current && current.epoch === backoffEpoch ? current.step : 0;
      const delay =
        POLL_BACKOFF_STEPS_MS[Math.min(stepIndex, POLL_BACKOFF_STEPS_MS.length - 1)] ?? 1_500;
      backoffBySignal.set(signal, {
        epoch: backoffEpoch,
        step: Math.min(stepIndex + 1, POLL_BACKOFF_STEPS_MS.length - 1),
      });
      return new Promise<void>((resolve, reject) => {
        const abort = () => {
          cancel(timer);
          reject(signal.reason);
        };
        const timer = schedule(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, delay);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    // Waits for the browser to report a connection again, or two seconds, whichever comes first.
    outagePause(signal) {
      return new Promise<void>((resolve, reject) => {
        const finish = () => {
          cancel(timer);
          window.removeEventListener("online", finish);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          cancel(timer);
          window.removeEventListener("online", finish);
          reject(signal.reason);
        };
        const timer = schedule(finish, 2_000);
        window.addEventListener("online", finish, { once: true });
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

export type DeveloperIDESession = {
  start(slot: AbortSlot): AbortController;
  abort(slot: AbortSlot): void;
  clearIfCurrent(slot: AbortSlot, controller: AbortController): boolean;
  abortIfCurrent(slot: AbortSlot, controller: AbortController): void;
  abortAll(): void;
  syncEditorScope(projectID: string | undefined, allowed: boolean): boolean;
  consumeEditorAdmission(retry: number): boolean;
  syncSourceScope(workspaceID: string | undefined, allowed: boolean): boolean;
  markNavigationSent(id: string): boolean;
  resetNavigation(): void;
};

export function createDeveloperIDESession(): DeveloperIDESession {
  const slots: Record<AbortSlot, AbortController | undefined> = {
    sourceRecovery: undefined,
    sourceObservation: undefined,
    frameReload: undefined,
  };
  const tracking: {
    sentNavigation: string | undefined;
    admittedEditorRetry: number | undefined;
    lastEditorScope: string | undefined;
    lastSourceScope: string | undefined;
  } = {
    sentNavigation: undefined,
    admittedEditorRetry: undefined,
    lastEditorScope: undefined,
    lastSourceScope: undefined,
  };

  return {
    start(slot) {
      const controller = new AbortController();
      slots[slot] = controller;
      return controller;
    },
    abort(slot) {
      slots[slot]?.abort();
      slots[slot] = undefined;
    },
    clearIfCurrent(slot, controller) {
      if (slots[slot] !== controller) return false;
      slots[slot] = undefined;
      return true;
    },
    abortIfCurrent(slot, controller) {
      controller.abort();
      if (slots[slot] === controller) slots[slot] = undefined;
    },
    abortAll() {
      for (const slot of Object.keys(slots) as AbortSlot[]) {
        slots[slot]?.abort();
        slots[slot] = undefined;
      }
    },
    syncEditorScope(projectID, allowed) {
      const scope = `${projectID ?? ""}:${allowed}`;
      const changed = scope !== tracking.lastEditorScope;
      tracking.lastEditorScope = scope;
      return changed;
    },
    // Mount and explicit Retry admit once. Project/access changes and lost
    // acknowledgements only observe; they cannot reuse demand after Stop.
    consumeEditorAdmission(retry) {
      const shouldAdmit = tracking.admittedEditorRetry !== retry;
      tracking.admittedEditorRetry = retry;
      return shouldAdmit;
    },
    syncSourceScope(workspaceID, allowed) {
      const scope = `${workspaceID ?? ""}:${allowed}`;
      const changed = scope !== tracking.lastSourceScope;
      tracking.lastSourceScope = scope;
      return changed;
    },
    markNavigationSent(id) {
      if (tracking.sentNavigation === id) return false;
      tracking.sentNavigation = id;
      return true;
    },
    resetNavigation() {
      tracking.sentNavigation = undefined;
    },
  };
}

export function postWorkspaceSelection(
  frame: HTMLIFrameElement | undefined,
  origin: string | undefined,
  active: boolean,
  allowed: boolean,
  ready: boolean,
  workspaceID: string | undefined,
  availableSource: string | undefined,
  selectedWorkspaceID?: string | undefined,
) {
  if (
    active &&
    allowed &&
    ready &&
    workspaceID &&
    availableSource === workspaceID &&
    selectedWorkspaceID !== workspaceID &&
    origin
  )
    frame?.contentWindow?.postMessage({ type: "kabiro:select-workspace", workspaceID }, origin);
}

export interface IDEThemePalette {
  readonly accent?: string;
  readonly surfaceRGB?: string;
}

export function postThemePreference(
  frame: HTMLIFrameElement | undefined,
  origin: string | undefined,
  allowed: boolean,
  ready: boolean,
  theme: "light" | "dark",
  palette?: IDEThemePalette,
) {
  if (allowed && ready && origin)
    frame?.contentWindow?.postMessage(
      {
        type: "kabiro:set-theme",
        theme,
        ...(palette?.accent ? { accent: palette.accent } : {}),
        ...(palette?.surfaceRGB ? { surfaceRGB: palette.surfaceRGB } : {}),
      },
      origin,
    );
}

export function postServiceLogsFocus(
  frame: HTMLIFrameElement | undefined,
  origin: string | undefined,
  allowed: boolean,
  ready: boolean,
  process?: string,
) {
  if (allowed && ready && origin)
    frame?.contentWindow?.postMessage(
      { type: "kabiro:focus-service-logs", ...(process ? { process } : {}) },
      origin,
    );
}

export function postActivityNavigation<Target extends { id: string; workspaceID: string }>(
  frame: HTMLIFrameElement | undefined,
  origin: string | undefined,
  active: boolean,
  allowed: boolean,
  ready: boolean,
  workspaceID: string | undefined,
  selectedWorkspaceID: string | undefined,
  target: Target | undefined,
  session: DeveloperIDESession,
) {
  if (
    target &&
    allowed &&
    active &&
    ready &&
    target.workspaceID === workspaceID &&
    selectedWorkspaceID === workspaceID &&
    origin &&
    frame?.contentWindow &&
    session.markNavigationSent(target.id)
  )
    frame.contentWindow.postMessage({ ...target, type: "kabiro:open-activity" }, origin);
}

export function scheduleFrameReload(options: {
  session: DeveloperIDESession;
  timers: WaitTimers;
  onReconnecting: (value: boolean) => void;
  reloadFrame: () => void;
}) {
  const { session, timers, onReconnecting, reloadFrame } = options;
  session.abort("frameReload");
  const cancel = session.start("frameReload");
  onReconnecting(true);
  void timers
    .outagePause(cancel.signal)
    .then(() => {
      session.clearIfCurrent("frameReload", cancel);
      onReconnecting(false);
      reloadFrame();
    })
    .catch(() => {
      session.clearIfCurrent("frameReload", cancel);
    });
}

export function bindEditorWindowMessages<Preview extends { workspaceID: string }>(options: {
  props: {
    readonly workspaceID: string | undefined;
    readonly navigation?: { id: string; workspaceID: string } | undefined;
    readonly onDevelopmentPreview: (preview: Preview) => void;
    readonly onNavigationOutcome?: ((id: string, error?: string) => void) | undefined;
    readonly onActiveFile?: ((workspaceID: string, path: string | undefined) => void) | undefined;
    readonly onSubmitTicket?: ((workspaceID: string) => void) | undefined;
  };
  frame: () => HTMLIFrameElement | undefined;
  origin: () => string | undefined;
  selectedWorkspaceID: () => string | undefined;
  session: DeveloperIDESession;
  parsePreview: (raw: unknown) => Preview | null | undefined;
  onReady: () => void;
  onWorkspaceSelected: (workspaceID: string | undefined) => void;
}) {
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== options.frame()?.contentWindow || event.origin !== options.origin())
      return;
    handleEditorFrameMessage(event.data, {
      workspaceID: options.props.workspaceID,
      selectedWorkspaceID: options.selectedWorkspaceID(),
      navigation: options.props.navigation,
      session: options.session,
      parsePreview: options.parsePreview,
      onPreview: (preview) => options.props.onDevelopmentPreview(preview),
      onNavigationOutcome: (id, error) => options.props.onNavigationOutcome?.(id, error),
      onActiveFile: (workspaceID, path) => options.props.onActiveFile?.(workspaceID, path),
      onSubmitTicket: (workspaceID) => options.props.onSubmitTicket?.(workspaceID),
      onReady: options.onReady,
      onWorkspaceSelected: options.onWorkspaceSelected,
    });
  };
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

export function handleEditorFrameMessage<Preview extends { workspaceID: string }>(
  message: unknown,
  options: {
    workspaceID: string | undefined;
    selectedWorkspaceID: string | undefined;
    navigation: { id: string; workspaceID: string } | undefined;
    session: DeveloperIDESession;
    parsePreview: (raw: unknown) => Preview | null | undefined;
    onPreview: (preview: Preview) => void;
    onNavigationOutcome: ((id: string, error?: string) => void) | undefined;
    onActiveFile?: ((workspaceID: string, path: string | undefined) => void) | undefined;
    onSubmitTicket?: ((workspaceID: string) => void) | undefined;
    onReady: () => void;
    onWorkspaceSelected: (workspaceID: string | undefined) => void;
  },
) {
  if (!message || typeof message !== "object" || !("type" in message)) return;
  const preview = options.parsePreview(message);
  if (
    preview &&
    preview.workspaceID === options.workspaceID &&
    preview.workspaceID === options.selectedWorkspaceID
  ) {
    options.onPreview(preview);
    return;
  }
  if (message.type === "kabiro:ide-ready") {
    options.session.resetNavigation();
    options.session.abort("frameReload");
    options.onReady();
  } else if (
    message.type === "kabiro:workspace-selected" &&
    "workspaceID" in message &&
    message.workspaceID === options.workspaceID
  ) {
    options.onWorkspaceSelected(options.workspaceID);
  } else if (
    message.type === "kabiro:activity-opened" &&
    "id" in message &&
    "workspaceID" in message &&
    options.navigation &&
    message.id === options.navigation.id &&
    message.workspaceID === options.navigation.workspaceID
  ) {
    options.onNavigationOutcome?.(
      options.navigation.id,
      "error" in message && typeof message.error === "string"
        ? message.error.slice(0, 500)
        : undefined,
    );
  } else if (
    message.type === "kabiro:active-file" &&
    "workspaceID" in message &&
    typeof message.workspaceID === "string" &&
    message.workspaceID === options.workspaceID
  ) {
    const path =
      "path" in message && typeof message.path === "string" && message.path.length <= 4096
        ? message.path
        : undefined;
    options.onActiveFile?.(message.workspaceID, path);
  } else if (
    message.type === "kabiro:submit-ticket" &&
    "workspaceID" in message &&
    typeof message.workspaceID === "string" &&
    message.workspaceID === options.workspaceID
  ) {
    options.onSubmitTicket?.(message.workspaceID);
  }
}
