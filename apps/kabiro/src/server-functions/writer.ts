import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type {
  editingCommand,
  writerActivityCommand,
  writerTakeoverCommand,
} from "../writer/writer-command";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getChangeWriterStatus = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) => context.writer.status(context.actorID, z.uuid().parse(changeID))),
  );
export const takeOverChangeEditing = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof writerTakeoverCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.takeOver(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const requestChangeEditing = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof editingCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.request(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const approveChangeEditing = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof editingCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.approve(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const releaseChangeEditing = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof editingCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.release(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const takeOverIdleEditing = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof editingCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.takeIdle(context.actorID, z.uuid().parse(changeID), input),
    ),
  );
export const recordChangeEditingActivity = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof writerActivityCommand>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.writer.activity(context.actorID, z.uuid().parse(changeID), input),
    ),
  );

registerSharedReads(getChangeWriterStatus);
