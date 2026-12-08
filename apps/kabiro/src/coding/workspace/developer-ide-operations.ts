import type { DeveloperIDEState } from "#domain/workspace/developer-ide";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceSourceView } from "./contracts";
import {
  applyEditorObservedReady,
  applyEditorObservedState,
  type EditorPhase,
  markEditorFailed,
  resetEditorForScopeChange,
  resumeEditorFromFailure,
  setEditorReconnectingPhase,
  TERMINAL_STATES,
  tolerant,
} from "./developer-ide-model";
import type { DeveloperIDESession, WaitTimers } from "./developer-ide-session";
import {
  applySourceChecked,
  applySourceObserved,
  beginSourceCheck,
  beginSourceObservation,
  beginStartingSelection,
  finishSourceCheck,
  finishStartingSelection,
  markSourceUnavailable,
  resetSourceToIdle,
  type SourcePhase,
  setSourceReconnectingPhase,
} from "./developer-ide-source-model";

type DeveloperIDEObserved = {
  epoch: number;
  state: DeveloperIDEState;
  failure?: string | null | undefined;
};

export function createDeveloperIDEActions(options: {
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
    options.setSourcePhase((prev) => beginSourceCheck(prev, workspaceID, check));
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
          markSourceUnavailable(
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
        options.setSourcePhase(finishSourceCheck);
    }
  }

  async function startSelection() {
    const { onStartSelection: start, projectID, allowed, workspaceID } = options.props;
    if (!allowed || workspaceID || !start || options.getSourcePhase().kind === "starting-selection")
      return;
    options.setSourcePhase(beginStartingSelection);
    try {
      await start();
    } catch (cause) {
      if (
        options.props.projectID === projectID &&
        options.props.onStartSelection === start &&
        !options.props.workspaceID
      )
        options.setSourcePhase((prev) =>
          markSourceUnavailable(
            prev,
            undefined,
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : "Workspace Start is unconfirmed. Check its recorded state before retrying.",
          ),
        );
    } finally {
      options.setSourcePhase(finishStartingSelection);
    }
  }

  return { retrySource, startSelection };
}

export function syncEditorObservation(options: {
  projectID: string | undefined;
  allowed: boolean;
  retry: number;
  session: DeveloperIDESession;
  timers: WaitTimers;
  ensure: (signal: AbortSignal, projectID: string) => Promise<DeveloperIDEObserved>;
  read: (signal: AbortSignal) => Promise<DeveloperIDEObserved>;
  setEditorPhase: (updater: (prev: EditorPhase) => EditorPhase) => void;
}) {
  const { projectID, allowed, retry, session, timers, ensure, read, setEditorPhase } = options;
  if (session.syncEditorScope(projectID, allowed)) {
    session.abort("frameReload");
    setEditorPhase(resetEditorForScopeChange);
  }
  if (!projectID || !allowed) return;
  const cancel = new AbortController();
  const signal = cancel.signal;
  setEditorPhase(resumeEditorFromFailure);
  const onReconnecting = (value: boolean) =>
    setEditorPhase((prev) => setEditorReconnectingPhase(prev, value));
  let pendingAdmit = session.consumeEditorAdmission(retry);
  void (async () => {
    let current = await tolerant(
      signal,
      () => {
        if (!pendingAdmit) return read(signal);
        pendingAdmit = false;
        return ensure(signal, projectID);
      },
      onReconnecting,
      timers.outagePause,
    );
    while (!signal.aborted) {
      if (current.state === "ready") {
        const { epoch, state } = current;
        setEditorPhase((prev) => {
          const result = applyEditorObservedReady(prev, epoch, state);
          if (result.changedEpoch) session.abort("frameReload");
          return result.phase;
        });
        return;
      }
      const observedState = current.state;
      setEditorPhase((prev) => applyEditorObservedState(prev, observedState));
      if (TERMINAL_STATES.has(observedState))
        throw new Error(current.failure ?? "Editor stopped. Reconnecting automatically…");
      await timers.pause(signal);
      current = await tolerant(signal, () => read(signal), onReconnecting, timers.outagePause);
    }
  })().catch((cause: unknown) => {
    if (!signal.aborted)
      setEditorPhase((prev) =>
        markEditorFailed(
          prev,
          cause instanceof Error ? plainErrorMessage(cause.message) : "Editor is unavailable.",
        ),
      );
  });
  return () => cancel.abort();
}

export function syncSourceObservation(options: {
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
    setSourcePhase((prev) => resetSourceToIdle(prev, scopeChanged));
    return;
  }
  setSourcePhase((prev) => beginSourceObservation(prev, workspaceID, scopeChanged));
  const cancel = session.start("sourceObservation");
  const signal = cancel.signal;
  const onReconnecting = (value: boolean) =>
    setSourcePhase((prev) => setSourceReconnectingPhase(prev, workspaceID, value));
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
        markSourceUnavailable(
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
