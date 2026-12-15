import { CommandError } from "../../shared/command-error";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import type { createPersonalCoding } from "./personal-coding";
import type { createWorkspaceSourceController } from "./source-controller";

export type { createWorkspaceCommands } from "./commands";
export { createWorkspaceLifecycle } from "./developer-ide-runtime";
export {
  deletePersonalWorkspaceFile,
  findConnectedPersonalWorkspace,
  readPersonalWorkspaceOverlay,
  writePersonalWorkspaceFiles,
} from "./personal-git";
export type { createWorkspaceSourceController } from "./source-controller";
export { resolvePublicSSHConfig } from "./ssh-gateway";
export { type createWorkspaceSubmission, workspaceSubmissionInput } from "./submission";

type PersonalCoding = ReturnType<typeof createPersonalCoding>;
type PCArgs<K extends keyof PersonalCoding> = Parameters<PersonalCoding[K]>;

export function createWorkspaceService(options: {
  sources: Pick<
    ReturnType<typeof createWorkspaceSourceController>,
    "get" | "ensure" | "ensurePersonal" | "ensureChange"
  >;
  editors: Pick<ReturnType<typeof createDeveloperIDEController>, "get" | "ensure">;
  personalCoding?: PersonalCoding;
}) {
  const pc = () => {
    if (!options.personalCoding)
      throw new CommandError("unavailable", "Personal coding agent is unavailable");
    return options.personalCoding;
  };

  return {
    listPersonalCodingSessions: (...a: PCArgs<"listSessions">) => pc().listSessions(...a),
    personalCodingView: (...a: PCArgs<"view">) => pc().view(...a),
    sendPersonalCodingPrompt: (...a: PCArgs<"prompt">) => pc().prompt(...a),
    replyPersonalCodingForm: (...a: PCArgs<"replyForm">) => pc().replyForm(...a),
    cancelPersonalCodingForm: (...a: PCArgs<"cancelForm">) => pc().cancelForm(...a),
    stopPersonalCoding: (...a: PCArgs<"stop">) => pc().stop(...a),
    resetPersonalCoding: (...a: PCArgs<"reset">) => pc().reset(...a),
    undoPersonalCoding: (...a: PCArgs<"undoLast">) => pc().undoLast(...a),
    diffPersonalCodingFile: (...a: PCArgs<"diffFile">) => pc().diffFile(...a),
    discardPersonalCoding: (...a: PCArgs<"discard">) => pc().discard(...a),
    shipPersonalCoding: (...a: PCArgs<"shipToReview">) => pc().shipToReview(...a),
    getSource: (userID: string, workspaceID: string) => options.sources.get(workspaceID, userID),
    ensureSource: (userID: string, workspaceID: string) =>
      options.sources.ensure(workspaceID, userID),
    ensurePersonalSource: (userID: string, projectID: string) =>
      options.sources.ensurePersonal(projectID, userID),
    ensureChangeSource: (userID: string, changeID: string) =>
      options.sources.ensureChange(changeID, userID),
    getEditor: (userID: string) => options.editors.get(userID),
    ensureEditor: (userID: string, projectID: string) => options.editors.ensure(projectID, userID),
  };
}
