import { and, asc, eq, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { agentTurn, attachment } from "#db/schema";
import type { BuildBrowserResult } from "#domain/agent-execution";
import {
  attachmentIDs,
  attachmentToolCallInput,
  attachmentToolCatalogue,
} from "#domain/conversation";
import { CommandError } from "../../shared/command-error";
import { createAttachmentStore } from "./store";
import { requireReadyProjectAttachmentIn } from "./store-context";

export type AttachmentTurnAuthority = {
  validateExecution: (id: string, forward?: (tx: DbExecutor) => Promise<void>) => Promise<boolean>;
};

const LOST_TASK_MSG = "Attachment access no longer owns this task.";

export function createAttachmentTools(
  database: ReturnType<typeof createDatabase>,
  turns: AttachmentTurnAuthority,
  store = createAttachmentStore(database),
) {
  async function withAuthorizedTurn<T>(
    turnID: string,
    invalidMessage: string,
    run: (tx: DbExecutor, scope: { createdBy: string; projectId: string }) => Promise<T>,
  ): Promise<T> {
    let result: T | undefined;
    const valid = await turns.validateExecution(turnID, async (tx) => {
      const [turnRow] = await tx
        .select({ input: agentTurn.input })
        .from(agentTurn)
        .where(eq(agentTurn.id, turnID));
      const rec =
        turnRow?.input && typeof turnRow.input === "object" && !Array.isArray(turnRow.input)
          ? (turnRow.input as Record<string, unknown>)
          : undefined;
      if (typeof rec?.["createdBy"] !== "string" || typeof rec?.["projectId"] !== "string")
        throw new CommandError("forbidden", LOST_TASK_MSG);
      result = await run(tx, { createdBy: rec["createdBy"], projectId: rec["projectId"] });
    });
    if (!valid) throw new CommandError("forbidden", invalidMessage);
    return result as T;
  }

  return {
    tools: () => attachmentToolCatalogue,
    discover: (turnID: string, content: string) =>
      withAuthorizedTurn(turnID, "Source attachment authority changed.", async (tx, scope) => {
        for (const id of attachmentIDs(content))
          await requireReadyProjectAttachmentIn(
            tx,
            scope.createdBy,
            scope.projectId,
            id,
            "not-found",
            "Source attachment is unavailable.",
          );
      }),
    async call(turnID: string, raw: unknown): Promise<BuildBrowserResult> {
      const call = attachmentToolCallInput.parse(raw);
      if (call.name === "attachment_list") {
        const rows = await withAuthorizedTurn(turnID, LOST_TASK_MSG, (tx, scope) =>
          tx
            .select({
              id: attachment.id,
              name: attachment.name,
              mediaType: attachment.mediaType,
              sha256: attachment.sha256,
              pages: query<number>`jsonb_array_length(${attachment.objects})-1`,
              textCharacters: query<number>`COALESCE(${attachment.textCharacters}, char_length(${attachment.textContent}))`,
            })
            .from(attachment)
            .where(
              and(
                eq(attachment.projectId, scope.projectId),
                eq(attachment.state, "ready"),
                or(eq(attachment.shared, true), eq(attachment.ownerId, scope.createdBy)),
              ),
            )
            .orderBy(asc(attachment.createdAt), asc(attachment.id))
            .limit(41)
            .offset(call.arguments.offset),
        );
        const files = rows.slice(0, 40).map((file) => ({
          ...file,
          textCharacters: Number(file.textCharacters),
        }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                files,
                nextOffset: rows.length > 40 ? call.arguments.offset + 40 : null,
                context: "",
                nextContextOffset: null,
              }),
            },
          ],
        };
      }
      const asset = await withAuthorizedTurn(turnID, LOST_TASK_MSG, (tx, scope) =>
        requireReadyProjectAttachmentIn(
          tx,
          scope.createdBy,
          scope.projectId,
          call.arguments.id,
          "not-found",
          "Attachment is unavailable in this Project",
          { includeText: true },
        ),
      );
      const { image, mediaType, ...text } = await store.modelReadAsset(
        asset,
        call.arguments.page,
        call.arguments.offset,
      );
      if (image && !mediaType)
        throw new CommandError("unavailable", "Attachment image format is missing.");
      return {
        content: [
          { type: "text", text: JSON.stringify(text) },
          ...(image && mediaType
            ? [{ type: "image" as const, mimeType: mediaType, data: image }]
            : []),
        ],
      };
    },
  };
}
