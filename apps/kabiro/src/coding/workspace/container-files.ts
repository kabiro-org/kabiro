import { createHmac } from "node:crypto";
import { and, eq, ne, notInArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { operation } from "#db/schema";
import {
  type ContainerFileMutation,
  containerFileMutation,
  containerFilePath,
  decodeUTF8Text,
  UTF8TextPageError,
  type WorkspaceTransferInput,
  workspaceTransferInput,
} from "#domain/workspace";
import { workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { createRuntimeController, RuntimeHub } from "../runtime/api";
import { createWorkspaceComputeAccess } from "./compute-access";

const CHUNK_BYTES = 256 << 10;
const FILE_OP_KIND = "workspace.file_op";
const FILE_TRANSFER_KIND = "workspace.file_transfer";
const OFFSET_SCHEMA = z
  .number()
  .int()
  .nonnegative()
  .max(128 << 20);

const nativeFileSchema = z.object({
  id: z.uuid().optional(),
  path: z.string().optional(),
  version: z.string().optional(),
  bytes: OFFSET_SCHEMA,
  directory: z.boolean().default(false),
  content: z.string().max(350_000).default(""),
  offset: z.number().int().nonnegative().default(0),
  nextOffset: OFFSET_SCHEMA.default(0),
  complete: z.boolean().default(false),
});

type NativeFileResult = z.infer<typeof nativeFileSchema>;
const TRANSFER_PHASES = new Set([
  "preparing",
  "active",
  "committing",
  "committed",
  "releasing",
  "released",
  "uncertain",
] as const);
type TransferPhase = typeof TRANSFER_PHASES extends Set<infer T> ? T : never;

type TransferRecord = {
  id: string;
  workspaceID: string;
  attemptID: string;
  actorID: string;
  direction: "upload" | "download";
  digest: string;
  path: string;
  state: TransferPhase;
  result: unknown;
  expiresAt: Date;
};

type TransferDeps = {
  database: ReturnType<typeof createDatabase>;
  hub: RuntimeHub;
  isClosing(): boolean;
  digest(value: unknown): string;
  authorize(userID: string, workspaceID: string, write?: boolean): Promise<void>;
  ready(workspaceID: string, userID: string, write?: boolean, attemptID?: string): Promise<string>;
  call(
    userID: string,
    workspaceID: string,
    attemptID: string,
    action: string,
    data: unknown,
    write: boolean,
  ): Promise<unknown>;
};

function formatTransferView(row: TransferRecord, now = Date.now()) {
  const result = row.result ? nativeFileSchema.parse(row.result) : undefined;
  return {
    transferID: row.id,
    workspaceID: row.workspaceID,
    attemptID: row.attemptID,
    direction: row.direction,
    path: row.path,
    state: row.state,
    expiresAt: row.expiresAt.toISOString(),
    bytes: result?.bytes ?? null,
    sha256: result?.version ?? null,
    nextOffset: result?.nextOffset ?? 0,
    chunkBytes: CHUNK_BYTES,
    expired: row.expiresAt.getTime() <= now,
  };
}

function createContainerFileTransfers(deps: TransferDeps) {
  const { database, hub, digest, authorize, ready, call } = deps;
  const transferRowWhere = (id: string) =>
    and(eq(operation.id, id), eq(operation.kind, FILE_TRANSFER_KIND));
  const markUncertain = (
    id: string,
    condition: ReturnType<typeof eq> | ReturnType<typeof notInArray>,
  ) =>
    database.db
      .update(operation)
      .set({ state: "uncertain", updatedAt: query`now()` })
      .where(and(transferRowWhere(id), condition));

  async function loadTransfer(userID: string, id: string, active = true): Promise<TransferRecord> {
    const [row] = await database.db
      .select({
        id: operation.id,
        workspaceID: operation.scopeId,
        attemptID: query<string>`${operation.payload}->>'runtimeAttemptId'`,
        actorID: operation.createdBy,
        direction: query<"upload" | "download">`${operation.payload}->>'direction'`,
        digest: query<string>`${operation.payload}->>'inputDigest'`,
        path: query<string>`${operation.payload}->>'path'`,
        state: operation.state,
        result: operation.result,
        expiresAt: operation.leaseExpiresAt,
      })
      .from(operation)
      .where(and(transferRowWhere(z.uuid().parse(id)), eq(operation.createdBy, userID)));
    if (!row?.actorID) throw new CommandError("not-found", "File transfer not found");
    const state: TransferPhase = TRANSFER_PHASES.has(row.state as TransferPhase)
      ? (row.state as TransferPhase)
      : "uncertain";
    const record: TransferRecord = {
      ...row,
      actorID: row.actorID,
      state,
      expiresAt: z.coerce.date().parse(row.expiresAt),
    };
    await authorize(userID, record.workspaceID, record.direction === "upload");
    if (
      active &&
      (record.expiresAt.getTime() <= Date.now() ||
        record.state === "released" ||
        record.state === "releasing")
    )
      throw new CommandError(
        "conflict",
        "File transfer expired or was released. Its identity cannot be reused.",
      );
    return record;
  }

  async function readyTransfer(userID: string, row: TransferRecord) {
    const attemptID = await ready(
      row.workspaceID,
      userID,
      row.direction === "upload",
      row.attemptID,
    );
    if (attemptID !== row.attemptID)
      throw new CommandError(
        "conflict",
        "Transfer belongs to a different Runtime Attempt. It cannot be recreated.",
      );
  }

  async function observe(row: TransferRecord, result: NativeFileResult) {
    if (result.id !== row.id || result.path !== row.path)
      throw new CommandError(
        "unavailable",
        "Native transfer identity differs from its retained intent",
      );
    const { content: _content, ...compact } = result;
    const committed = row.direction === "upload" && result.complete;
    await database.db
      .update(operation)
      .set({
        result: compact,
        state: query`CASE WHEN ${operation.state} IN ('committed','releasing','released')
          THEN ${operation.state} WHEN ${committed} THEN 'committed'
          WHEN ${operation.payload}->>'commitAttemptedAt' IS NOT NULL THEN ${operation.state} ELSE 'active' END`,
        completedAt: query`CASE WHEN ${operation.completedAt} IS NOT NULL THEN ${operation.completedAt}
          WHEN ${committed} THEN now() ELSE NULL END`,
        updatedAt: query`now()`,
      })
      .where(transferRowWhere(row.id));
  }

  async function status(userID: string, id: string) {
    const row = await loadTransfer(userID, id, false);
    if (
      row.state !== "released" &&
      row.expiresAt.getTime() > Date.now() &&
      hub.connected(row.attemptID)
    ) {
      try {
        await observe(
          row,
          nativeFileSchema.parse(
            await call(
              userID,
              row.workspaceID,
              row.attemptID,
              "file-transfer-status",
              { id },
              false,
            ),
          ),
        );
      } catch {
        await authorize(userID, row.workspaceID);
        await markUncertain(
          id,
          notInArray(operation.state, ["committed", "releasing", "released"]),
        );
      }
    }
    return formatTransferView(await loadTransfer(userID, id, false));
  }

  async function begin(userID: string, value: WorkspaceTransferInput) {
    const input = workspaceTransferInput.parse(value);
    await authorize(userID, input.workspaceID, input.direction === "upload");
    const fingerprint = digest(input);
    const idempotencyKey = `${FILE_TRANSFER_KIND}:${input.requestID}`;
    const [existing] = await database.db
      .select({
        digest: query<string>`${operation.payload}->>'inputDigest'`,
        actorID: operation.createdBy,
      })
      .from(operation)
      .where(eq(operation.idempotencyKey, idempotencyKey));
    if (existing) {
      if (existing.digest !== fingerprint || existing.actorID !== userID)
        throw new CommandError(
          "conflict",
          "File transfer identity already records different input",
        );
      return status(userID, input.requestID);
    }
    const attemptID = await ready(input.workspaceID, userID, input.direction === "upload");
    const created = await database.client.begin(async (sql) => {
      if (input.direction === "upload")
        await workspaceWriteAuthorityIn(sql, input.workspaceID, userID);
      else await workspaceAuthorityIn(sql, input.workspaceID, userID, true);
      const [row] = await drizzleTransaction(sql)
        .insert(operation)
        .values({
          id: input.requestID,
          kind: FILE_TRANSFER_KIND,
          scopeType: "workspace",
          scopeId: input.workspaceID,
          idempotencyKey,
          state: "preparing",
          createdBy: userID,
          leaseExpiresAt: query`now() + interval '30 minutes'`,
          payload: {
            runtimeAttemptId: attemptID,
            direction: input.direction,
            inputDigest: fingerprint,
            path: input.path,
          },
        })
        .onConflictDoNothing()
        .returning({ id: operation.id });
      return Boolean(row);
    });
    if (!created) return begin(userID, input);
    const row = await loadTransfer(userID, input.requestID);
    try {
      await observe(
        row,
        nativeFileSchema.parse(
          await call(
            userID,
            input.workspaceID,
            attemptID,
            `file-${input.direction}-begin`,
            {
              id: input.requestID,
              path: input.path,
              ...(input.version ? { version: input.version } : {}),
              ...(input.direction === "upload" ? { bytes: input.bytes, sha256: input.sha256 } : {}),
            },
            input.direction === "upload",
          ),
        ),
      );
    } catch (cause) {
      await markUncertain(row.id, eq(operation.state, "preparing"));
      throw cause;
    }
    return formatTransferView(await loadTransfer(userID, row.id));
  }

  async function upload(userID: string, id: string, offset: number, content: Uint8Array) {
    OFFSET_SCHEMA.parse(offset);
    if (content.byteLength > CHUNK_BYTES)
      throw new CommandError("invalid", "Upload chunk exceeds 256 KiB");
    const row = await loadTransfer(userID, id);
    if (row.direction !== "upload" || row.state !== "active")
      throw new CommandError("conflict", "Upload is not active. Observe its existing transfer ID.");
    await readyTransfer(userID, row);
    await database.client.begin(async (sql) => {
      await workspaceWriteAuthorityIn(sql, row.workspaceID, userID);
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({ state: operation.state })
        .from(operation)
        .where(transferRowWhere(id))
        .for("update");
      if (current?.state !== "active") throw new CommandError("conflict", "Upload state changed");
      const response = await hub.childRequest(
        row.attemptID,
        {
          operationId: crypto.randomUUID(),
          action: "file-upload-chunk",
          data: JSON.stringify({ id, offset, content: Buffer.from(content).toString("base64") }),
        },
        async (send) => {
          if (deps.isClosing()) throw new CommandError("unavailable", "Kabiro is stopping");
          send();
        },
      );
      if (!response) throw new CommandError("unavailable", "Upload chunk outcome is unconfirmed");
      const result = nativeFileSchema.parse(JSON.parse(response));
      const { content: _content, ...compact } = result;
      if (result.id !== id || result.path !== row.path)
        throw new CommandError("unavailable", "Native upload identity changed");
      await db
        .update(operation)
        .set({ result: compact, updatedAt: query`now()` })
        .where(transferRowWhere(id));
    });
    return formatTransferView(await loadTransfer(userID, id));
  }

  async function download(userID: string, id: string, offset: number, limit = CHUNK_BYTES) {
    OFFSET_SCHEMA.parse(offset);
    z.number().int().positive().max(CHUNK_BYTES).parse(limit);
    const row = await loadTransfer(userID, id);
    if (row.direction !== "download" || row.state !== "active")
      throw new CommandError("conflict", "Download is not active");
    await readyTransfer(userID, row);
    const result = nativeFileSchema.parse(
      await call(
        userID,
        row.workspaceID,
        row.attemptID,
        "file-download-chunk",
        { id, offset, limit },
        false,
      ),
    );
    const retained = nativeFileSchema.parse(row.result);
    const content = Buffer.from(result.content, "base64");
    if (
      result.id !== row.id ||
      result.path !== row.path ||
      result.version !== retained.version ||
      result.bytes !== retained.bytes ||
      result.offset !== offset ||
      result.nextOffset !== offset + content.length ||
      content.length > limit
    )
      throw new CommandError("unavailable", "Download bytes do not match the pinned transfer");
    return {
      content,
      offset,
      nextOffset: result.nextOffset,
      complete: result.complete,
      bytes: result.bytes,
      sha256: result.version,
    };
  }

  async function commit(userID: string, id: string) {
    const row = await loadTransfer(userID, id);
    if (row.direction !== "upload") throw new CommandError("conflict", "Only uploads commit");
    if (row.state === "committed") return formatTransferView(row);
    await readyTransfer(userID, row);
    const [claimed] = await database.db
      .update(operation)
      .set({
        state: "committing",
        payload: query`${operation.payload} || jsonb_build_object('commitAttemptedAt', now())`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          transferRowWhere(id),
          eq(operation.state, "active"),
          query`${operation.payload}->>'commitAttemptedAt' IS NULL`,
        ),
      )
      .returning({ id: operation.id });
    if (!claimed) return status(userID, id);
    try {
      await observe(
        row,
        nativeFileSchema.parse(
          await call(userID, row.workspaceID, row.attemptID, "file-upload-commit", { id }, true),
        ),
      );
    } catch (cause) {
      await markUncertain(id, eq(operation.state, "committing"));
      throw cause;
    }
    return formatTransferView(await loadTransfer(userID, id));
  }

  async function release(userID: string, id: string) {
    const row = await loadTransfer(userID, id, false);
    if (row.state === "released") return formatTransferView(row);
    await database.db
      .update(operation)
      .set({ state: "releasing", updatedAt: query`now()` })
      .where(and(transferRowWhere(id), ne(operation.state, "released")));
    await call(
      userID,
      row.workspaceID,
      row.attemptID,
      "file-release",
      { id },
      row.direction === "upload",
    );
    await database.db
      .update(operation)
      .set({
        state: "released",
        completedAt: query`COALESCE(${operation.completedAt}, now())`,
        updatedAt: query`now()`,
      })
      .where(transferRowWhere(id));
    return formatTransferView(await loadTransfer(userID, id, false));
  }

  return { begin, status, upload, download, commit, release };
}

function validateContainerTextPage(
  result: z.infer<typeof nativeFileSchema>,
  parsed: { path: string; offset: number; limit: number; version?: string | undefined },
  content: Buffer,
) {
  const validWindow =
    result.path === parsed.path &&
    Boolean(result.version) &&
    result.offset === parsed.offset &&
    content.length <= parsed.limit &&
    result.nextOffset === parsed.offset + content.length &&
    result.nextOffset <= result.bytes &&
    result.complete === (result.nextOffset === result.bytes) &&
    (result.complete || content.length > 0);
  if (!validWindow)
    throw new CommandError("unavailable", "Container text page has an invalid byte window");
  if (parsed.version && result.version !== parsed.version)
    throw new CommandError("conflict", "File changed between pages");
}

function mapContainerReadError(cause: unknown): never {
  if (
    cause instanceof UTF8TextPageError ||
    (cause instanceof Error && cause.message.startsWith("UTF-8 text page "))
  )
    throw new CommandError("invalid", cause.message);
  if (cause instanceof Error && cause.message === "container file version changed")
    throw new CommandError("conflict", "File changed between pages");
  throw cause;
}

export function createWorkspaceContainerFiles(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: Pick<
    ReturnType<typeof createRuntimeController>,
    "start" | "startPersisted" | "resumeForSource" | "get"
  >,
  signingKey: string,
) {
  let closing = false;
  const pending = new Set<Promise<unknown>>();
  const ready = createWorkspaceComputeAccess(database, hub, runtime, () => closing);
  const digest = (value: unknown) =>
    createHmac("sha256", signingKey).update(JSON.stringify(value)).digest("hex");

  async function track<T>(run: () => Promise<T>) {
    if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
    const promise = run();
    pending.add(promise);
    try {
      return await promise;
    } finally {
      pending.delete(promise);
    }
  }

  const authorize = (userID: string, workspaceID: string, write = false) =>
    database.client.begin(async (sql) => {
      if (write) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
      else await workspaceAuthorityIn(sql, workspaceID, userID, true);
    });

  async function call(
    userID: string,
    workspaceID: string,
    attemptID: string,
    action: string,
    data: unknown,
    write: boolean,
  ) {
    const response = await hub.childRequest(
      attemptID,
      { operationId: crypto.randomUUID(), action, data: JSON.stringify(data) },
      async (send) => {
        await database.client.begin(async (sql) => {
          if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
          if (write) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
          else await workspaceAuthorityIn(sql, workspaceID, userID, true);
          send();
        });
      },
    );
    if (!response) throw new CommandError("unavailable", "Container file outcome is unconfirmed");
    await authorize(userID, workspaceID);
    return JSON.parse(response) as unknown;
  }

  const transfers = createContainerFileTransfers({
    database,
    hub,
    isClosing: () => closing,
    digest,
    authorize,
    ready,
    call,
  });

  return {
    begin: (userID: string, input: WorkspaceTransferInput) =>
      track(() => transfers.begin(userID, input)),
    status: (userID: string, id: string) => track(() => transfers.status(userID, id)),
    context: (userID: string, workspaceID: string) =>
      track(async () => {
        const attemptID = await ready(z.uuid().parse(workspaceID), userID, false);
        return z
          .object({
            workspaceFolder: z.string(),
            checkoutFolder: z.string().optional(),
            userID: z.number().int(),
          })
          .parse(await call(userID, workspaceID, attemptID, "file-context", {}, false));
      }),
    read: (
      userID: string,
      input: {
        workspaceID: string;
        path: string;
        offset?: number | undefined;
        limit?: number | undefined;
        version?: string | undefined;
      },
    ) =>
      track(async () => {
        const parsed = z
          .object({
            workspaceID: z.uuid(),
            path: containerFilePath,
            offset: z
              .number()
              .int()
              .nonnegative()
              .max(128 << 20)
              .default(0),
            limit: z.number().int().positive().max(16384).default(8192),
            version: z.string().optional(),
          })
          .parse(input);
        const attemptID = await ready(parsed.workspaceID, userID, false);
        try {
          const result = nativeFileSchema.parse(
            await call(userID, parsed.workspaceID, attemptID, "file-read", parsed, false),
          );
          const content = Buffer.from(result.content, "base64");
          validateContainerTextPage(result, parsed, content);
          return {
            path: result.path,
            bytes: result.bytes,
            version: result.version,
            content: decodeUTF8Text(content),
            nextOffset: result.complete ? null : result.nextOffset,
          };
        } catch (cause) {
          mapContainerReadError(cause);
        }
      }),
    list: (
      userID: string,
      input: { workspaceID: string; path: string; offset?: number; limit?: number },
    ) =>
      track(async () => {
        const parsed = z
          .object({
            workspaceID: z.uuid(),
            path: containerFilePath,
            offset: z.number().int().nonnegative().max(10000).default(0),
            limit: z.number().int().positive().max(100).default(50),
          })
          .parse(input);
        const attemptID = await ready(parsed.workspaceID, userID, false);
        return z
          .object({ entries: z.array(nativeFileSchema), nextOffset: z.number().int().nullable() })
          .parse(await call(userID, parsed.workspaceID, attemptID, "file-list", parsed, false));
      }),
    mutate: (userID: string, value: ContainerFileMutation) =>
      track(async () => {
        const input = containerFileMutation.parse(value);
        await authorize(userID, input.workspaceID, true);
        const fingerprint = digest(input);
        const idempotencyKey = `${FILE_OP_KIND}:${input.requestID}`;
        const [existing] = await database.db
          .select({
            digest: query<string>`${operation.payload}->>'inputDigest'`,
            actorID: operation.createdBy,
            result: operation.result,
          })
          .from(operation)
          .where(eq(operation.idempotencyKey, idempotencyKey));
        if (existing) {
          if (existing.digest !== fingerprint || existing.actorID !== userID)
            throw new CommandError(
              "conflict",
              "File operation identity already records different input",
            );
          return existing.result ?? { requestID: input.requestID, state: "uncertain" };
        }
        const attemptID = await ready(input.workspaceID, userID);
        const [created] = await database.db
          .insert(operation)
          .values({
            id: input.requestID,
            kind: FILE_OP_KIND,
            scopeType: "workspace",
            scopeId: input.workspaceID,
            idempotencyKey,
            state: "pending",
            createdBy: userID,
            payload: {
              runtimeAttemptId: attemptID,
              action: input.action,
              inputDigest: fingerprint,
            },
          })
          .onConflictDoNothing()
          .returning({ id: operation.id });
        if (!created)
          throw new CommandError(
            "conflict",
            "File operation already admitted. Observe it using the same request identity.",
          );
        const result = nativeFileSchema.parse(
          await call(userID, input.workspaceID, attemptID, `file-${input.action}`, input, true),
        );
        await database.db
          .update(operation)
          .set({
            state: "completed",
            result,
            completedAt: query`now()`,
            updatedAt: query`now()`,
          })
          .where(and(eq(operation.id, input.requestID), eq(operation.kind, FILE_OP_KIND)));
        return result;
      }),
    upload: (userID: string, id: string, offset: number, content: Uint8Array) =>
      track(() => transfers.upload(userID, id, offset, content)),
    download: (userID: string, id: string, offset: number, limit = CHUNK_BYTES) =>
      track(() => transfers.download(userID, id, offset, limit)),
    commit: (userID: string, id: string) => track(() => transfers.commit(userID, id)),
    release: (userID: string, id: string) => track(() => transfers.release(userID, id)),
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}
