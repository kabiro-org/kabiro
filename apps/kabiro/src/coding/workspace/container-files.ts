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
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { createRuntimeController, RuntimeHub } from "../runtime/api";
import { createWorkspaceComputeAccess } from "./compute-access";

const CHUNK_BYTES = 256 << 10;
const MAX_TRANSFERS = 256;
const TRANSFER_TTL_MS = 30 * 60 * 1_000;
const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(128 << 20);

const nativeFileSchema = z.object({
  id: z.uuid().optional(),
  path: z.string().optional(),
  version: z.string().optional(),
  bytes: offsetSchema,
  directory: z.boolean().default(false),
  content: z.string().max(350_000).default(""),
  offset: z.number().int().nonnegative().default(0),
  nextOffset: offsetSchema.default(0),
  complete: z.boolean().default(false),
});
type NativeFile = z.infer<typeof nativeFileSchema>;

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

const readSchema = z.object({
  workspaceID: z.uuid(),
  path: containerFilePath,
  offset: offsetSchema.default(0),
  limit: z.number().int().positive().max(16384).default(8192),
  version: z.string().optional(),
});

const listSchema = z.object({
  workspaceID: z.uuid(),
  path: containerFilePath,
  offset: z.number().int().nonnegative().max(10000).default(0),
  limit: z.number().int().positive().max(100).default(50),
});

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

export function createWorkspaceContainerFiles(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: Pick<
    ReturnType<typeof createRuntimeController>,
    "start" | "startPersisted" | "resumeForSource" | "get"
  >,
) {
  let closing = false;
  const transfers = new Map<string, TransferRecord>();
  const queues = new Map<string, Promise<unknown>>();
  const ready = createWorkspaceComputeAccess(database, hub, runtime, () => closing);

  const authorize = (userID: string, workspaceID: string, write = false) =>
    database.client.begin(async (sql) => {
      if (write) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
      else await workspaceAuthorityIn(sql, workspaceID, userID, false);
    });

  async function send(attemptID: string, action: string, data: unknown) {
    if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
    const response = await hub.childRequest(attemptID, {
      operationId: crypto.randomUUID(),
      action,
      data: JSON.stringify(data),
    });
    if (!response) throw new CommandError("unavailable", "Container file outcome is unconfirmed");
    return JSON.parse(response) as unknown;
  }

  function serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const prev = queues.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    const clear = () => {
      if (queues.get(id) === tail) queues.delete(id);
    };
    const tail = next.then(clear, clear);
    queues.set(id, tail);
    return next;
  }

  async function loadTransfer(userID: string, id: string, active = true): Promise<TransferRecord> {
    const row = transfers.get(z.uuid().parse(id));
    if (!row || row.actorID !== userID)
      throw new CommandError("not-found", "File transfer not found");
    await authorize(userID, row.workspaceID, row.direction === "upload");
    if (active && (row.expiresAt <= Date.now() || row.state === "released"))
      throw new CommandError("conflict", "File transfer expired or was released");
    return row;
  }

  function recordProgress(row: TransferRecord, result: NativeFile) {
    const { content: _c, ...compact } = result;
    if (compact.nextOffset >= row.nextOffset) {
      row.nextOffset = compact.nextOffset;
      row.result = compact;
    } else if (!row.result) {
      row.result = compact;
    }
  }

  function pruneTransfers(now: number) {
    for (const [id, r] of transfers) {
      if (r.expiresAt <= now) transfers.delete(id);
    }
    if (transfers.size < MAX_TRANSFERS) return;
    for (const [id, r] of transfers) {
      if (transfers.size < MAX_TRANSFERS) return;
      if (r.state !== "active") transfers.delete(id);
    }
  }

  return {
    async context(userID: string, workspaceID: string) {
      const attemptID = await ready(z.uuid().parse(workspaceID), userID, false);
      return z
        .object({
          workspaceFolder: z.string(),
          checkoutFolder: z.string().optional(),
          userID: z.number().int(),
        })
        .parse(await send(attemptID, "file-context", {}));
    },

    async read(userID: string, input: z.input<typeof readSchema>) {
      const parsed = readSchema.parse(input);
      const attemptID = await ready(parsed.workspaceID, userID, false);
      try {
        const result = nativeFileSchema.parse(await send(attemptID, "file-read", parsed));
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
      const attemptID = await ready(parsed.workspaceID, userID, false);
      return z
        .object({ entries: z.array(nativeFileSchema), nextOffset: z.number().int().nullable() })
        .parse(await send(attemptID, "file-list", parsed));
    },

    async mutate(userID: string, value: ContainerFileMutation) {
      const input = containerFileMutation.parse(value);
      const attemptID = await ready(input.workspaceID, userID, true);
      return nativeFileSchema.parse(await send(attemptID, `file-${input.action}`, input));
    },

    async begin(userID: string, value: WorkspaceTransferInput) {
      const input = workspaceTransferInput.parse(value);
      const attemptID = await ready(input.workspaceID, userID, input.direction === "upload");
      return serialize(input.requestID, async () => {
        const now = Date.now();
        pruneTransfers(now);
        if (transfers.has(input.requestID)) {
          throw new CommandError("conflict", "File transfer request ID is already in use");
        }
        const result = nativeFileSchema.parse(
          await send(attemptID, `file-${input.direction}-begin`, {
            id: input.requestID,
            path: input.path,
            ...(input.version ? { version: input.version } : {}),
            ...(input.direction === "upload" ? { bytes: input.bytes, sha256: input.sha256 } : {}),
          }),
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

    async status(userID: string, id: string) {
      const parsedID = z.uuid().parse(id);
      return serialize(parsedID, async () => {
        const row = await loadTransfer(userID, parsedID, false);
        if (row.state === "active" && row.expiresAt > Date.now() && hub.connected(row.attemptID)) {
          try {
            recordProgress(
              row,
              nativeFileSchema.parse(
                await send(row.attemptID, "file-transfer-status", { id: row.id }),
              ),
            );
          } catch {
            /* keep last observed progress */
          }
        }
        return formatView(row);
      });
    },

    async upload(userID: string, id: string, offset: number, content: Uint8Array) {
      offsetSchema.parse(offset);
      if (content.byteLength > CHUNK_BYTES)
        throw new CommandError("invalid", "Upload chunk exceeds 256 KiB");
      const parsedID = z.uuid().parse(id);
      return serialize(parsedID, async () => {
        const row = await loadTransfer(userID, parsedID);
        if (row.direction !== "upload" || row.state !== "active")
          throw new CommandError("conflict", "Upload is not active");
        await ready(row.workspaceID, userID, true, row.attemptID);
        const result = nativeFileSchema.parse(
          await send(row.attemptID, "file-upload-chunk", {
            id: parsedID,
            offset,
            content: Buffer.from(content).toString("base64"),
          }),
        );
        recordProgress(row, result);
        return formatView(row);
      });
    },

    async download(userID: string, id: string, offset: number, limit = CHUNK_BYTES) {
      offsetSchema.parse(offset);
      z.number().int().positive().max(CHUNK_BYTES).parse(limit);
      const parsedID = z.uuid().parse(id);
      return serialize(parsedID, async () => {
        const row = await loadTransfer(userID, parsedID);
        if (row.direction !== "download" || row.state !== "active")
          throw new CommandError("conflict", "Download is not active");
        await ready(row.workspaceID, userID, false, row.attemptID);
        const result = nativeFileSchema.parse(
          await send(row.attemptID, "file-download-chunk", { id: row.id, offset, limit }),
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

    async commit(userID: string, id: string) {
      const parsedID = z.uuid().parse(id);
      return serialize(parsedID, async () => {
        const row = await loadTransfer(userID, parsedID);
        if (row.direction !== "upload") throw new CommandError("conflict", "Only uploads commit");
        if (row.state === "committed") return formatView(row);
        await ready(row.workspaceID, userID, true, row.attemptID);
        recordProgress(
          row,
          nativeFileSchema.parse(await send(row.attemptID, "file-upload-commit", { id: parsedID })),
        );
        row.state = "committed";
        return formatView(row);
      });
    },

    async release(userID: string, id: string) {
      const parsedID = z.uuid().parse(id);
      return serialize(parsedID, async () => {
        const row = await loadTransfer(userID, parsedID, false);
        if (row.state === "released") return formatView(row);
        await send(row.attemptID, "file-release", { id: parsedID });
        row.state = "released";
        return formatView(row);
      });
    },

    async close() {
      closing = true;
    },
  };
}
