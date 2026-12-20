import { and, asc, eq, or, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { attachment } from "#db/schema";
import type { BuildBrowserResult } from "#domain/agent-execution";
import {
  attachmentIDs,
  attachmentToolCallInput,
  attachmentToolCatalogue,
} from "#domain/conversation";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import { createAttachmentStore } from "./store";
import { requireReadyProjectAttachmentIn } from "./store-context";

const LOST_TASK_MSG = "Attachment access no longer owns this task.";

export function createAttachmentTools(
  database: ReturnType<typeof createDatabase>,
  store = createAttachmentStore(database),
) {
  async function withAuthorizedTurn<T>(
    turnID: string,
    invalidMessage: string,
    run: (tx: DbExecutor, scope: { createdBy: string; projectId: string }) => Promise<T>,
  ): Promise<T> {
    const active = activeRuns.get(turnID);
    if (!active) throw new CommandError("forbidden", invalidMessage);
    return database.db.transaction((tx) =>
      run(tx, { createdBy: active.userId, projectId: active.projectId }),
    );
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
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                files: rows
                  .slice(0, 40)
                  .map((f) => ({ ...f, textCharacters: Number(f.textCharacters) })),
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
