import { z } from "zod";
import { writerViewSchema } from "#domain/workspace";
import type { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import type { createChangeWriterController } from "./writer-controller";

export const editingCommand = z.strictObject({
  commandID: z.uuid(),
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const writerActivityCommand = z.strictObject({
  epoch: z.number().int().positive(),
  kind: z.enum(["edit", "heartbeat"]),
});

export async function executeEditingCommand(
  writers: Pick<ReturnType<typeof createChangeWriterController>, "release" | "takeIdle">,
  action: string,
  changeID: string,
  userID: string,
  raw: unknown,
) {
  const input = editingCommand.parse(raw);
  if (action === "release") return writers.release(changeID, userID, input.commandID, input.epoch);
  return writers.takeIdle(changeID, userID, input.commandID, input.epoch);
}

function confirmed(value: unknown) {
  const result = writerViewSchema.safeParse(value);
  if (!result.success)
    throw new CommandError(
      "unavailable",
      "Editing outcome is unconfirmed. Check its status before retrying.",
    );
  return result.data;
}

export function createWriterService(
  writers: Pick<
    ReturnType<typeof createChangeWriterController>,
    "status" | "view" | "takeOver" | "release" | "takeIdle" | "activity"
  >,
  access: Pick<ReturnType<typeof createAccessController>, "requireChange">,
) {
  const project = (userID: string, changeID: string) => access.requireChange(userID, changeID);
  return {
    async status(userID: string, changeID: string) {
      await project(userID, changeID);
      return confirmed(await writers.status(changeID, userID));
    },
    async observe(userID: string, changeID: string) {
      await project(userID, changeID);
      // view() also reconciles an already commissioned editing handoff or release.
      // Browser cancellation must not interrupt that existing lifecycle.
      return confirmed(await writers.view(changeID, userID));
    },
    async takeOver(userID: string, changeID: string, raw: z.input<typeof editingCommand>) {
      await project(userID, changeID);
      const input = editingCommand.parse(raw);
      return confirmed(
        await writers.takeOver(
          changeID,
          userID,
          input.commandID,
          undefined,
          undefined,
          input.epoch,
        ),
      );
    },
    async release(userID: string, changeID: string, raw: z.input<typeof editingCommand>) {
      await project(userID, changeID);
      const input = editingCommand.parse(raw);
      return confirmed(await writers.release(changeID, userID, input.commandID, input.epoch));
    },
    async takeIdle(userID: string, changeID: string, raw: z.input<typeof editingCommand>) {
      await project(userID, changeID);
      const input = editingCommand.parse(raw);
      return confirmed(await writers.takeIdle(changeID, userID, input.commandID, input.epoch));
    },
    async activity(userID: string, changeID: string, raw: z.input<typeof writerActivityCommand>) {
      await project(userID, changeID);
      const input = writerActivityCommand.parse(raw);
      await writers.activity(changeID, userID, input.epoch, input.kind);
    },
  };
}
