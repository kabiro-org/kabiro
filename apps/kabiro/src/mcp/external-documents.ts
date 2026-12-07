import { z } from "zod";
import { workspaceSubmissionInput } from "../workspace/api";
import { type ExternalToolContext, workspaceInput } from "./external-schemas";

export function registerDocumentTools({ services, actor, tool }: ExternalToolContext) {
  const userID = actor.userID;

  tool(
    "inspectWorkspaceSubmission",
    "Observe the saved Ticket checkout HEAD, remote branch and changed files before explicitly submitting. This does not approve anything.",
    workspaceInput,
    false,
    (input) => services.workspaceSubmission.inspect(userID, input.workspaceID),
  );

  tool(
    "submitWorkspace",
    "Explicitly capture the saved Ticket checkout and submit its exact commit for Verification and independent review. This grants no approval or Delivery authority.",
    workspaceSubmissionInput,
    true,
    (input) => services.workspaceSubmission.submit(userID, input),
  );

  tool(
    "getWorkspaceSubmission",
    "Observe an immutable Ticket submission without replaying commit or push.",
    z.strictObject({ requestID: z.uuid() }),
    false,
    (input) => services.workspaceSubmission.observe(userID, input.requestID),
  );
}
