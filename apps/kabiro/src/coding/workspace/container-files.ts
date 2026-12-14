import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  type ContainerFileMutation,
  containerFileMutation,
  containerFilePath,
  decodeUTF8Text,
  UTF8TextPageError,
  type WorkspaceTransferInput,
  workspaceTransferInput,
} from "#domain/workspace";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import type { RuntimeHub } from "../runtime/api";
import { createWorkspaceChildSession, pruneMap, type WorkspaceRuntime } from "./compute-access";

export const CHUNK_BYTES = 1 << 20;
const READ_CHUNK_BYTES = 256 << 10;
const MAX_TRANSFERS = 256;
const TRANSFER_TTL_MS = 30 * 60 * 1_000;
const SEND_MESSAGES = { unconfirmed: "Container file outcome is unconfirmed" };

export const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(128 << 20);
export const chunkLimitSchema = z.number().int().positive().max(CHUNK_BYTES);
const readLimitSchema = z.number().int().positive().max(READ_CHUNK_BYTES);

const nativeFileSchema = z.object({
  id: z.uuid().optional(),
  path: z.string().optional(),
  version: z.string().optional(),
  bytes: offsetSchema,
  directory: z.boolean().default(false),
  content: z.string().max(1_400_000).default(""),
  offset: z.number().int().nonnegative().default(0),
  nextOffset: offsetSchema.default(0),
  complete: z.boolean().default(false),
});
type NativeFile = z.infer<typeof nativeFileSchema>;

const contextSchema = z.object({
  workspaceFolder: z.string(),
  checkoutFolder: z.string().optional(),
  userID: z.number().int(),
});
const listResultSchema = z.object({
  entries: z.array(nativeFileSchema),
  nextOffset: z.number().int().nullable(),
});
const readSchema = z.object({
  workspaceID: z.uuid(),
  path: containerFilePath,
  offset: offsetSchema.default(0),
  limit: readLimitSchema.default(65_536),
  version: z.string().optional(),
});
const listSchema = z.object({
  workspaceID: z.uuid(),
  path: containerFilePath,
  offset: z.number().int().nonnegative().max(10000).default(0),
  limit: z.number().int().positive().max(100).default(50),
});

type TransferRecord = {
  id: string;
  workspaceID: string;
  attemptID: string;
  actorID: string;
  direction: "upload" | "download";
  path: string;
  state: "active" | "committed" | "released";
  result: Omit<NativeFile, "content"> | undefined;
  nextOffset: number;
  expiresAt: number;
};

const formatView = (row: TransferRecord, now = Date.now()) => ({
  transferID: row.id,
  workspaceID: row.workspaceID,
  attemptID: row.attemptID,
  direction: row.direction,
  path: row.path,
  state: row.state,
  expiresAt: new Date(row.expiresAt).toISOString(),
  bytes: row.result?.bytes ?? null,
  sha256: row.result?.version ?? null,
  nextOffset: row.nextOffset,
  chunkBytes: CHUNK_BYTES,
  expired: row.expiresAt <= now,
});

function recordProgress(row: TransferRecord, { content: _, ...compact }: NativeFile) {
  if (compact.nextOffset >= row.nextOffset) {
    row.nextOffset = compact.nextOffset;
    row.result = compact;
  } else if (!row.result) row.result = compact;
}

export function createWorkspaceContainerFiles(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: WorkspaceRuntime,
) {
  const transfers = new Map<string, TransferRecord>();
  const queue = createKeyedQueue();
  const session = createWorkspaceChildSession(database, hub, runtime);
  const send = <T>(attemptID: string, action: string, data: unknown, schema: z.ZodType<T>) =>
    session.send(attemptID, action, data, schema, SEND_MESSAGES);

  const ensureReady = (row: TransferRecord, userID: string) =>
    hub.ready(row.attemptID)
      ? Promise.resolve()
      : session
          .ready(row.workspaceID, userID, row.direction === "upload", row.attemptID)
          .then(() => {});

  async function withTransfer<T>(
    userID: string,
    id: string,
    active: boolean,
    fn: (row: TransferRecord) => Promise<T>,
  ) {
    const parsedID = z.uuid().parse(id);
    return queue.run(parsedID, async () => {
      const row = transfers.get(parsedID);
      if (!row || row.actorID !== userID)
        throw new CommandError("not-found", "File transfer not found");
      await session.authorize(userID, row.workspaceID, row.direction === "upload");
      if (active && (row.expiresAt <= Date.now() || row.state === "released"))
        throw new CommandError("conflict", "File transfer expired or was released");
      return fn(row);
    });
  }

  return {
    async context(userID: string, workspaceID: string) {
      const attemptID = await session.ready(z.uuid().parse(workspaceID), userID, false);
      return send(attemptID, "file-context", {}, contextSchema);
    },

    async read(userID: string, input: z.input<typeof readSchema>) {
      const parsed = readSchema.parse(input);
      const attemptID = await session.ready(parsed.workspaceID, userID, false);
      try {
        const result = await send(attemptID, "file-read", parsed, nativeFileSchema);
        if (parsed.version && result.version !== parsed.version)
          throw new CommandError("conflict", "File changed between pages");
        return {
          path: result.path,
          bytes: result.bytes,
          version: result.version,
          content: decodeUTF8Text(Buffer.from(result.content, "base64")),
          nextOffset: result.complete ? null : result.nextOffset,
        };
      } catch (cause) {
        if (
          cause instanceof UTF8TextPageError ||
          (cause instanceof Error && cause.message.startsWith("UTF-8 text page "))
        )
          throw new CommandError("invalid", cause.message);
        if (cause instanceof Error && cause.message === "container file version changed")
          throw new CommandError("conflict", "File changed between pages");
        throw cause;
      }
    },

    async list(userID: string, input: z.input<typeof listSchema>) {
      const parsed = listSchema.parse(input);
      const attemptID = await session.ready(parsed.workspaceID, userID, false);
      return send(attemptID, "file-list", parsed, listResultSchema);
    },

    async mutate(userID: string, value: ContainerFileMutation) {
      const input = containerFileMutation.parse(value);
      const attemptID = await session.ready(input.workspaceID, userID, true);
      return send(attemptID, `file-${input.action}`, input, nativeFileSchema);
    },

    async begin(userID: string, value: WorkspaceTransferInput) {
      const input = workspaceTransferInput.parse(value);
      const attemptID = await session.ready(
        input.workspaceID,
        userID,
        input.direction === "upload",
      );
      return queue.run(input.requestID, async () => {
        const now = Date.now();
        for (const [id, r] of transfers) if (r.expiresAt <= now) transfers.delete(id);
        pruneMap(transfers, MAX_TRANSFERS, (r) => r.state !== "active", true);
        if (transfers.has(input.requestID))
          throw new CommandError("conflict", "File transfer request ID is already in use");
        const result = await send(
          attemptID,
          `file-${input.direction}-begin`,
          {
            id: input.requestID,
            path: input.path,
            ...(input.version ? { version: input.version } : {}),
            ...(input.direction === "upload" ? { bytes: input.bytes, sha256: input.sha256 } : {}),
          },
          nativeFileSchema,
        );
        const row: TransferRecord = {
          id: input.requestID,
          workspaceID: input.workspaceID,
          attemptID,
          actorID: userID,
          direction: input.direction,
          path: input.path,
          state: "active",
          result: undefined,
          nextOffset: 0,
          expiresAt: now + TRANSFER_TTL_MS,
        };
        recordProgress(row, result);
        transfers.set(row.id, row);
        return formatView(row, now);
      });
    },

    status: (userID: string, id: string) =>
      withTransfer(userID, id, false, async (row) => {
        if (row.state === "active" && row.expiresAt > Date.now() && hub.connected(row.attemptID)) {
          try {
            recordProgress(
              row,
              await send(row.attemptID, "file-transfer-status", { id: row.id }, nativeFileSchema),
            );
          } catch {
            /* keep last observed progress */
          }
        }
        return formatView(row);
      }),

    async upload(userID: string, id: string, offset: number, content: Uint8Array) {
      offsetSchema.parse(offset);
      if (content.byteLength > CHUNK_BYTES)
        throw new CommandError("invalid", "Upload chunk exceeds 1 MiB");
      return withTransfer(userID, id, true, async (row) => {
        if (row.direction !== "upload" || row.state !== "active")
          throw new CommandError("conflict", "Upload is not active");
        await ensureReady(row, userID);
        recordProgress(
          row,
          await send(
            row.attemptID,
            "file-upload-chunk",
            { id: row.id, offset, content: Buffer.from(content).toString("base64") },
            nativeFileSchema,
          ),
        );
        return formatView(row);
      });
    },

    async download(userID: string, id: string, offset: number, limit = CHUNK_BYTES) {
      offsetSchema.parse(offset);
      chunkLimitSchema.parse(limit);
      return withTransfer(userID, id, true, async (row) => {
        if (row.direction !== "download" || row.state !== "active")
          throw new CommandError("conflict", "Download is not active");
        await ensureReady(row, userID);
        const result = await send(
          row.attemptID,
          "file-download-chunk",
          { id: row.id, offset, limit },
          nativeFileSchema,
        );
        return {
          content: Buffer.from(result.content, "base64"),
          offset,
          nextOffset: result.nextOffset,
          complete: result.complete,
          bytes: result.bytes,
          sha256: result.version,
        };
      });
    },

    commit: (userID: string, id: string) =>
      withTransfer(userID, id, true, async (row) => {
        if (row.direction !== "upload") throw new CommandError("conflict", "Only uploads commit");
        if (row.state === "committed") return formatView(row);
        await ensureReady(row, userID);
        recordProgress(
          row,
          await send(row.attemptID, "file-upload-commit", { id: row.id }, nativeFileSchema),
        );
        row.state = "committed";
        return formatView(row);
      }),

    release: (userID: string, id: string) =>
      withTransfer(userID, id, false, async (row) => {
        if (row.state === "released") return formatView(row);
        await send(row.attemptID, "file-release", { id: row.id }, z.unknown());
        row.state = "released";
        return formatView(row);
      }),

    async close() {
      session.close();
    },
  };
}
