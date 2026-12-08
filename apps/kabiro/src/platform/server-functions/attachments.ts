import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { attachmentInput } from "#domain/conversation/attachments";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getAttachmentUsage = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.attachments.usage(z.uuid().parse(projectID), context.actorID)),
  );

export const getAttachmentMetadata = createServerFn({ method: "POST" })
  .validator((args: [attachmentID: string]) => args)
  .handler(async ({ data: [attachmentID] }) =>
    kabiroRead((context) =>
      context.attachments.metadata(context.actorID, z.uuid().parse(attachmentID)),
    ),
  );

export const beginAttachment = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof attachmentInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.attachments.begin(context.actorID, attachmentInput.parse(input)),
    ),
  );

registerSharedReads(getAttachmentUsage, getAttachmentMetadata);
