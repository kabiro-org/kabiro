import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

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

export const replyPersonalCodingForm = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, input: z.input<typeof personalCodingFormReplyInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.replyPersonalCodingForm(
        context.actorID,
        z.uuid().parse(workspaceID),
        personalCodingFormReplyInput.parse(input),
      ),
    ),
  );

export const cancelPersonalCodingForm = createServerFn({ method: "POST" })
  .validator(
    (args: [workspaceID: string, input: z.input<typeof personalCodingFormCancelInput>]) => args,
  )
  .handler(async ({ data: [workspaceID, input] }) =>
    kabiroWrite((context) =>
      context.workspaces.cancelPersonalCodingForm(
        context.actorID,
        z.uuid().parse(workspaceID),
        personalCodingFormCancelInput.parse(input),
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

registerSharedReads(getPersonalCodingView);
