import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { workspaceShareInput } from "#domain/workspace/sharing";
import {
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import { workspaceSubmissionInput } from "../../coding/workspace/submission";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const inspectWorkspaceSubmission = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.inspectSubmission(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );
export const submitWorkspace = createServerFn({ method: "POST" })
  .validator((args: [input: unknown]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.workspaces.submit(context.actorID, workspaceSubmissionInput.parse(input)),
    ),
  );

export const getAvailableWorkspaces = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.workspaces.available(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const getWorkspaceCollaboration = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.collaboration(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );
export const enableWorkspaceCollaboration = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, commandID: string]) => args)
  .handler(async ({ data: [workspaceID, commandID] }) =>
    kabiroWrite((context) =>
      context.workspaces.enableCollaboration(
        context.actorID,
        z.uuid().parse(workspaceID),
        z.uuid().parse(commandID),
      ),
    ),
  );

export const getWorkspaceSharing = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.getSharing(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );

export const shareWorkspace = createServerFn({ method: "POST" })
  .validator((args: [input: unknown]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.workspaces.share(context.actorID, workspaceShareInput.parse(input)),
    ),
  );

export const getWorkspaceSource = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.getSource(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureSource(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensurePersonalSource(context.actorID, z.uuid().parse(projectID)),
    ),
  );

export const ensureChangeSource = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureChangeSource(context.actorID, z.uuid().parse(changeID)),
    ),
  );

export const getDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.workspaces.getEditor(context.actorID)));

export const ensureDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureEditor(context.actorID, z.uuid().parse(projectID)),
    ),
  );

export const stopDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroWrite((context) => context.workspaces.stopEditor(context.actorID)));

export const getPersonalCodingView = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroRead((context) =>
      context.workspaces.personalCodingView(
        context.actorID,
        z.uuid().parse(workspaceID),
        options ? personalCodingViewInput.parse(options) : undefined,
      ),
    ),
  );

export const sendPersonalCodingPrompt = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, input: unknown]) => args)
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.sendPersonalCodingPrompt(
        context.actorID,
        z.uuid().parse(workspaceID),
        personalCodingPromptInput.parse(input),
      ),
    ),
  );

export const stopPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.stopPersonalCoding(
        context.actorID,
        z.uuid().parse(workspaceID),
        options ? personalCodingViewInput.parse(options) : undefined,
      ),
    ),
  );

export const resetPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.resetPersonalCoding(
        context.actorID,
        z.uuid().parse(workspaceID),
        options ? personalCodingViewInput.parse(options) : undefined,
      ),
    ),
  );

export const undoPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, options?: z.input<typeof personalCodingViewInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.undoPersonalCoding(
        context.actorID,
        z.uuid().parse(workspaceID),
        options ? personalCodingViewInput.parse(options) : undefined,
      ),
    ),
  );

export const diffPersonalCodingFile = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, path: string]) => args)
  .handler(async ({ data: [workspaceID, path] }) =>
    kabiroRead((context) =>
      context.workspaces.diffPersonalCodingFile(
        context.actorID,
        z.uuid().parse(workspaceID),
        z.string().min(1).max(500).parse(path),
      ),
    ),
  );

export const discardPersonalCoding = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        workspaceID: string,
        path?: string | undefined,
        options?: z.input<typeof personalCodingViewInput>,
      ],
    ) => args,
  )
  .handler(async ({ data: [workspaceID, path, options] }) =>
    kabiroWrite((context) =>
      context.workspaces.discardPersonalCoding(
        context.actorID,
        z.uuid().parse(workspaceID),
        path ? z.string().min(1).max(500).parse(path) : undefined,
        options ? personalCodingViewInput.parse(options) : undefined,
      ),
    ),
  );

export const shipPersonalCoding = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string, input?: z.input<typeof personalCodingShipInput>]) => args)
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.shipPersonalCoding(
        context.actorID,
        z.uuid().parse(workspaceID),
        input ? personalCodingShipInput.parse(input) : undefined,
      ),
    ),
  );

registerSharedReads(
  inspectWorkspaceSubmission,
  getWorkspaceSource,
  getDeveloperIDE,
  getWorkspaceSharing,
  getAvailableWorkspaces,
  getWorkspaceCollaboration,
  getPersonalCodingView,
);
