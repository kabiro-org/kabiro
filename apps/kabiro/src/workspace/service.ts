import type { z } from "zod";
import { CommandError } from "../command-error";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import type {
  createPersonalCoding,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "./personal-coding";
import type { createWorkspaceSourceController } from "./source-controller";
import type { createWorkspaceSubmission, workspaceSubmissionInput } from "./submission";

export function createWorkspaceService(options: {
  sources: Pick<
    ReturnType<typeof createWorkspaceSourceController>,
    "get" | "ensure" | "ensurePersonal" | "ensureChange"
  >;
  editors: Pick<ReturnType<typeof createDeveloperIDEController>, "get" | "ensure" | "stop">;
  revokeEditor(userID: string): void | Promise<void>;
  submission?: ReturnType<typeof createWorkspaceSubmission>;
  personalCoding?: ReturnType<typeof createPersonalCoding>;
}) {
  return {
    personalCodingView(
      userID: string,
      workspaceID: string,
      viewOptions?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.view(userID, workspaceID, viewOptions);
    },
    sendPersonalCodingPrompt(
      userID: string,
      workspaceID: string,
      input: z.input<typeof personalCodingPromptInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.prompt(userID, workspaceID, input);
    },
    stopPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.stop(userID, workspaceID, opts);
    },
    resetPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.reset(userID, workspaceID, opts);
    },
    undoPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.undoLast(userID, workspaceID, opts);
    },
    diffPersonalCodingFile(userID: string, workspaceID: string, path: string) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.diffFile(userID, workspaceID, path);
    },
    discardPersonalCoding(
      userID: string,
      workspaceID: string,
      path?: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.discard(userID, workspaceID, path, opts);
    },
    shipPersonalCoding(
      userID: string,
      workspaceID: string,
      input?: z.input<typeof personalCodingShipInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.shipToReview(userID, workspaceID, input);
    },
    inspectSubmission(userID: string, workspaceID: string) {
      if (!options.submission) throw new CommandError("unavailable", "Submission is unavailable");
      return options.submission.inspect(userID, workspaceID);
    },
    submit(userID: string, input: z.infer<typeof workspaceSubmissionInput>) {
      if (!options.submission) throw new CommandError("unavailable", "Submission is unavailable");
      return options.submission.submit(userID, input);
    },
    getSource: (userID: string, workspaceID: string) => options.sources.get(workspaceID, userID),
    ensureSource: (userID: string, workspaceID: string) =>
      options.sources.ensure(workspaceID, userID),
    ensurePersonalSource: (userID: string, projectID: string) =>
      options.sources.ensurePersonal(projectID, userID),
    ensureChangeSource: (userID: string, changeID: string) =>
      options.sources.ensureChange(changeID, userID),
    getEditor: (userID: string) => options.editors.get(userID),
    ensureEditor: (userID: string, projectID: string) => options.editors.ensure(projectID, userID),
    async stopEditor(userID: string) {
      // Revoke established grants only after the same controller has recorded
      // Stop. Losing a browser response does not roll back that decision.
      await options.editors.stop(userID);
      await options.revokeEditor(userID);
    },
  };
}
