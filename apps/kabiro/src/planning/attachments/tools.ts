import { and, asc, eq, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, attachment, attachmentReference } from "#db/schema";
import type { BuildBrowserResult } from "#domain/agent-execution";
import {
  attachmentIDs,
  attachmentToolCallInput,
  attachmentToolCatalogue,
} from "#domain/conversation";
import { type BlobRef, readJsonBlob, readTextBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { createAttachmentStore, readableAttachmentIn } from "./store";
import {
  type AttachmentRow,
  formatAttachmentContext,
  requireReadyProjectAttachmentIn,
} from "./store-context";

export type AttachmentTurnAuthority = {
  validateExecution: (
    id: string,
    ownerToken: string,
    forward?: (sql: DatabaseTransaction) => Promise<void>,
  ) => Promise<boolean>;
};

type TurnCommandScope = {
  createdBy: string;
  projectId: string;
};

function parseTurnCommandScope(input: unknown): TurnCommandScope | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  if (typeof record["createdBy"] !== "string" || typeof record["projectId"] !== "string") {
    return null;
  }
  return { createdBy: record["createdBy"], projectId: record["projectId"] };
}

export function createAttachmentTools(
  database: ReturnType<typeof createDatabase>,
  turns: AttachmentTurnAuthority,
  store = createAttachmentStore(database),
) {
  return {
    tools: () => attachmentToolCatalogue,
    async discover(turnID: string, token: string, content: string) {
      const ids = attachmentIDs(content);
      const valid = await turns.validateExecution(turnID, token, async (sql) => {
        const db = drizzleTransaction(sql);
        const [turnRow] = await db
          .select({ input: agentTurn.input })
          .from(agentTurn)
          .where(eq(agentTurn.id, turnID));
        const scope = parseTurnCommandScope(turnRow?.input);
        if (!scope)
          throw new CommandError("forbidden", "Attachment access no longer owns this task.");
        for (const id of ids) {
          const asset = await readableAttachmentIn(sql, scope.createdBy, id);
          if (asset.projectId !== scope.projectId || asset.state !== "ready")
            throw new CommandError("not-found", "Source attachment is unavailable.");
          await db
            .insert(attachmentReference)
            .values({ attachmentId: id, kind: "turn", referenceId: turnID, shared: false })
            .onConflictDoNothing();
        }
      });
      if (!valid) throw new CommandError("forbidden", "Source attachment authority changed.");
    },
    async call(turnID: string, token: string, raw: unknown): Promise<BuildBrowserResult> {
      const call = attachmentToolCallInput.parse(raw);
      if (call.name === "attachment_list") {
        let rows: Array<{
          id: string;
          name: string;
          mediaType: string;
          sha256: string;
          pages: number;
          textContent: string;
          textCharacters: number | null;
        }> = [];
        let rawContexts: Record<string, string> | BlobRef | null = null;
        const valid = await turns.validateExecution(turnID, token, async (sql) => {
          const db = drizzleTransaction(sql);
          const [turnRow] = await db
            .select({
              input: agentTurn.input,
              attachmentContexts: query<
                Record<string, string> | BlobRef | null
              >`NULLIF(${agentTurn.meta}->'attachmentContexts', 'null'::jsonb)`,
            })
            .from(agentTurn)
            .where(eq(agentTurn.id, turnID));
          const scope = parseTurnCommandScope(turnRow?.input);
          if (!scope)
            throw new CommandError("forbidden", "Attachment access no longer owns this task.");
          rawContexts = turnRow?.attachmentContexts ?? null;
          rows = await db
            .select({
              id: attachment.id,
              name: attachment.name,
              mediaType: attachment.mediaType,
              sha256: attachment.sha256,
              pages: query<number>`jsonb_array_length(${attachment.objects})-1`,
              textContent: attachment.textContent,
              textCharacters: attachment.textCharacters,
            })
            .from(attachment)
            .innerJoin(attachmentReference, eq(attachmentReference.attachmentId, attachment.id))
            .where(
              and(
                eq(attachmentReference.kind, "turn"),
                eq(attachmentReference.referenceId, turnID),
                eq(attachment.projectId, scope.projectId),
                eq(attachment.state, "ready"),
              ),
            )
            .orderBy(asc(attachment.createdAt), asc(attachment.id))
            .limit(41)
            .offset(call.arguments.offset);
        });
        if (!valid)
          throw new CommandError("forbidden", "Attachment access no longer owns this task.");
        const [files, contexts] = await Promise.all([
          Promise.all(
            rows.slice(0, 40).map(async ({ textContent, textCharacters, ...file }) => ({
              ...file,
              textCharacters:
                textCharacters !== null ? textCharacters : (await readTextBlob(textContent)).length,
            })),
          ),
          rawContexts
            ? readJsonBlob<Record<string, string>>(rawContexts)
            : Promise.resolve({} as Record<string, string>),
        ]);
        const context = formatAttachmentContext(contexts);
        const offset = call.arguments.contextOffset;
        if (offset > context.length)
          throw new CommandError("conflict", "Attachment context offset is out of range.");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                files,
                nextOffset: rows.length > 40 ? call.arguments.offset + 40 : null,
                context: context.slice(offset, offset + 16000),
                nextContextOffset: context.length > offset + 16000 ? offset + 16000 : null,
              }),
            },
          ],
        };
      }
      let asset: AttachmentRow | undefined;
      const valid = await turns.validateExecution(turnID, token, async (sql) => {
        const db = drizzleTransaction(sql);
        const [turnRow] = await db
          .select({ input: agentTurn.input })
          .from(agentTurn)
          .where(eq(agentTurn.id, turnID));
        const scope = parseTurnCommandScope(turnRow?.input);
        if (!scope)
          throw new CommandError("forbidden", "Attachment access no longer owns this task.");
        const [reference] = await db
          .select({ attachmentId: attachmentReference.attachmentId })
          .from(attachmentReference)
          .where(
            and(
              eq(attachmentReference.kind, "turn"),
              eq(attachmentReference.referenceId, turnID),
              eq(attachmentReference.attachmentId, call.arguments.id),
            ),
          );
        if (!reference)
          throw new CommandError("not-found", "This file is not admitted for this task.");
        asset = await requireReadyProjectAttachmentIn(
          sql,
          scope.createdBy,
          scope.projectId,
          call.arguments.id,
          "not-found",
          "Attachment is unavailable in this Project",
        );
      });
      if (!valid || !asset)
        throw new CommandError("forbidden", "Attachment access no longer owns this task.");
      const result = await store.modelReadAsset(asset, call.arguments.page, call.arguments.offset);
      const { image, mediaType, ...text } = result;
      const images: Array<{ type: "image"; mimeType: "image/jpeg"; data: string }> = [];
      if (image) {
        if (!mediaType)
          throw new CommandError("unavailable", "Attachment image format is missing.");
        images.push({ type: "image", mimeType: mediaType, data: image });
      }
      return {
        content: [{ type: "text", text: JSON.stringify(text) }, ...images],
      };
    },
  };
}
