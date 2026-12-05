import type { WorkspaceSourceView } from "./contracts";
import { checkWorkspaceSource, startWorkspaceSelection } from "./developer-ide-operations";
import type { DeveloperIDESession } from "./developer-ide-session";
import type { SourcePhase } from "./developer-ide-source-model";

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
    await checkWorkspaceSource({
      workspaceID,
      session: options.session,
      getSourcePhase: options.getSourcePhase,
      setSourcePhase: options.setSourcePhase,
      isScopeStillActive: () => options.props.workspaceID === workspaceID && options.props.allowed,
      ensure: (signal) => options.ensureSource(signal, workspaceID),
      onRetryObservation: options.onRetrySourceObservation,
    });
  }

  function startSelection() {
    const start = options.props.onStartSelection;
    const projectID = options.props.projectID;
    return startWorkspaceSelection({
      allowed: options.props.allowed,
      workspaceID: options.props.workspaceID,
      starting: options.getSourcePhase().kind === "starting-selection",
      start,
      isScopeStillActive: () =>
        options.props.projectID === projectID &&
        options.props.onStartSelection === start &&
        !options.props.workspaceID,
      setSourcePhase: options.setSourcePhase,
    });
  }

  return { retrySource, startSelection };
}
