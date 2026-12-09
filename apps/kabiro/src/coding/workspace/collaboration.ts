import { createHash } from "node:crypto";
import { and, eq, gt, inArray, ne, sql as query } from "drizzle-orm";
import * as Y from "yjs";
import { z } from "zod";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withAdvisoryLock,
} from "#db/client";
import {
  auditEvent,
  authSession,
  authUser,
  developmentWorkspace,
  oauthClient,
  workspaceSharedDocument,
} from "#db/schema";
import { lockChangeWriterIn, workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { readBinaryBlob, storeBinaryBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import type { createWorkspaceSourceController } from "./source-controller";

type CollaborationActor = {
  userID: string;
  sessionID: string;
  kind: "person" | "agent";
  oauthClientID?: string;
};

type Presence = CollaborationActor & {
  workspaceID: string;
  path: string;
  participantID: string;
  clientID: number;
  name: string;
  nameFetchedAt: number;
  color: string;
  cursor: { anchor: string; head: string } | null;
  seen: number;
};

const PRESENCE_TTL_MS = 30_000;
const NAME_CACHE_TTL_MS = 60_000;
const MAX_WORKSPACE_PARTICIPANTS = 256;
const PARTICIPANT_COLORS = ["#375dc5", "#a23c69", "#137363", "#8f5a12", "#7b46b3", "#a44032"];

class CollaborationPresenceRoom {
  readonly #database: ReturnType<typeof createDatabase>;
  readonly #presence = new Map<string, Presence>();

  constructor(database: ReturnType<typeof createDatabase>) {
    this.#database = database;
  }

  #pruneExpired() {
    const cutoff = Date.now() - PRESENCE_TTL_MS;
    for (const [id, peer] of this.#presence) if (peer.seen < cutoff) this.#presence.delete(id);
  }

  async participants(workspaceID: string, userID: string, path?: string) {
    this.#pruneExpired();
    const peers = [...this.#presence.values()].filter(
      (peer) => peer.workspaceID === workspaceID && (!path || peer.path === path),
    );
    const sessionIDs = [...new Set(peers.map((peer) => peer.sessionID))];
    const activeSessions = sessionIDs.length
      ? new Set(
          (
            await this.#database.db
              .select({ id: authSession.id, userId: authSession.userId })
              .from(authSession)
              .where(
                and(inArray(authSession.id, sessionIDs), gt(authSession.expiresAt, query`now()`)),
              )
          ).map((row) => `${row.userId}:${row.id}`),
        )
      : new Set<string>();
    const allowedUsers = new Map<string, boolean>();
    await this.#database.client.begin(async (sql) => {
      await workspaceAuthorityIn(sql, workspaceID, userID);
      allowedUsers.set(userID, true);
      for (const peer of peers) {
        if (
          !activeSessions.has(`${peer.userID}:${peer.sessionID}`) ||
          allowedUsers.has(peer.userID)
        )
          continue;
        try {
          await workspaceAuthorityIn(sql, workspaceID, peer.userID);
          allowedUsers.set(peer.userID, true);
        } catch {
          allowedUsers.set(peer.userID, false);
        }
      }
    });
    return peers
      .filter(
        (peer) =>
          activeSessions.has(`${peer.userID}:${peer.sessionID}`) && allowedUsers.get(peer.userID),
      )
      .map(
        ({
          sessionID: _session,
          seen: _seen,
          workspaceID: _workspace,
          nameFetchedAt: _nameFetchedAt,
          ...peer
        }) => peer,
      );
  }

  async touch(
    workspaceID: string,
    path: string,
    actor: CollaborationActor,
    input: SharedSyncInput,
  ) {
    this.#pruneExpired();
    const previous = this.#presence.get(input.participantID);
    if (
      !previous &&
      [...this.#presence.values()].filter((peer) => peer.workspaceID === workspaceID).length >=
        MAX_WORKSPACE_PARTICIPANTS
    )
      throw new CommandError("unavailable", "Workspace participant limit reached");
    if (
      previous &&
      (previous.userID !== actor.userID ||
        previous.sessionID !== actor.sessionID ||
        previous.oauthClientID !== actor.oauthClientID)
    )
      throw new CommandError("conflict", "Participant identity belongs to another connection");
    if (
      [...this.#presence.values()].some(
        (peer) =>
          peer.workspaceID === workspaceID &&
          peer.path === path &&
          peer.clientID === input.clientID &&
          peer.participantID !== input.participantID &&
          peer.seen > Date.now() - PRESENCE_TTL_MS,
      )
    )
      throw new CommandError("conflict", "Document client identity is already connected");
    const now = Date.now();
    let name = previous?.name;
    let nameFetchedAt = previous?.nameFetchedAt ?? 0;
    if (!name || now - nameFetchedAt > NAME_CACHE_TTL_MS) {
      const [person] = await this.#database.db
        .select({ name: query<string>`left(${authUser.name},160)` })
        .from(authUser)
        .where(eq(authUser.id, actor.userID));
      const [client] = actor.oauthClientID
        ? await this.#database.db
            .select({ name: query<string | null>`left(${oauthClient.name},80)` })
            .from(oauthClient)
            .where(eq(oauthClient.clientId, actor.oauthClientID))
        : [];
      name = `${person?.name ?? "Developer"}${actor.kind === "agent" ? ` · ${client?.name ?? "local agent"}` : ""}`;
      nameFetchedAt = now;
    }
    const hash = parseInt(createHash("sha256").update(actor.userID).digest("hex").slice(0, 8), 16);
    this.#presence.set(input.participantID, {
      workspaceID,
      path,
      ...actor,
      participantID: input.participantID,
      clientID: input.clientID,
      name,
      nameFetchedAt,
      color: PARTICIPANT_COLORS[hash % PARTICIPANT_COLORS.length] ?? "#375dc5",
      cursor: input.cursor ?? null,
      seen: now,
    });
  }

  async touchAgentEdit(workspaceID: string, path: string, actor: CollaborationActor, doc: Y.Doc) {
    const text = doc.getText("text");
    const previous = [...this.#presence.values()].find(
      (peer) =>
        peer.workspaceID === workspaceID &&
        peer.path === path &&
        peer.sessionID === actor.sessionID &&
        peer.oauthClientID === actor.oauthClientID &&
        peer.kind === "agent",
    );
    const encoded = Buffer.from(
      Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, text.length)),
    ).toString("base64");
    await this.touch(workspaceID, path, actor, {
      path,
      participantID: previous?.participantID ?? crypto.randomUUID(),
      clientID: previous?.clientID ?? doc.clientID,
      vector: "",
      cursor: { anchor: encoded, head: encoded },
    });
  }

  revoke(workspaceID: string, userID: string) {
    for (const [id, peer] of this.#presence)
      if (peer.workspaceID === workspaceID && peer.userID === userID) this.#presence.delete(id);
  }

  clear() {
    this.#presence.clear();
  }
}

const sharedDocumentPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part === ".git" ||
            part.startsWith(".kabiro-"),
        ),
    "Invalid shared document path",
  );

const sharedSyncInputSchema = z.strictObject({
  path: sharedDocumentPathSchema,
  participantID: z.uuid(),
  clientID: z.number().int().min(0).max(0xffffffff),
  vector: z.string().max(131072).default(""),
  update: z
    .string()
    .max(6 << 20)
    .optional(),
  cursor: z
    .object({ anchor: z.string().max(2048), head: z.string().max(2048) })
    .nullable()
    .optional(),
});

const sharedSaveInputSchema = z.strictObject({
  path: sharedDocumentPathSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});

const sharedEditInputSchema = z.strictObject({
  path: sharedDocumentPathSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  edits: z
    .array(
      z.strictObject({
        offset: z.number().int().nonnegative(),
        deleteCount: z.number().int().nonnegative(),
        text: z.string().max(65536),
      }),
    )
    .min(1)
    .max(100),
});

const sharedResolveInputSchema = z.strictObject({
  requestID: z.uuid(),
  path: sharedDocumentPathSchema,
  revision: z.string(),
  diskVersion: z.string(),
  choice: z.enum(["keep-shared", "use-saved"]),
});

type SharedSyncInput = z.infer<typeof sharedSyncInputSchema>;
type SharedDocumentEdit = z.infer<typeof sharedEditInputSchema>["edits"][number];

const diskFileSchema = z.object({
  version: z.string(),
  content: z.string().default(""),
  kind: z.literal("file"),
  size: z.number(),
  mtime: z.number(),
  ctime: z.number(),
});
type DiskFileRecord = z.infer<typeof diskFileSchema>;

type DiskDocumentSnapshot = {
  file: DiskFileRecord;
  content: string;
  missing: boolean;
};

type PersistedSharedDocumentRow = {
  state: Uint8Array;
  diskVersion: string;
  syncState: "clean" | "dirty" | "conflict";
};

type SharedDocumentBase = {
  doc: Y.Doc;
  diskVersion: string;
  file: DiskFileRecord;
  missing: boolean;
  /** True when reconciling against disk created or mutated the persisted state. */
  changed: boolean;
};

type SharedDocumentState =
  | ({ phase: "clean" } & SharedDocumentBase)
  | ({ phase: "dirty" } & SharedDocumentBase)
  | ({ phase: "conflict" } & SharedDocumentBase);

function documentRevision(doc: Y.Doc) {
  return createHash("sha256").update(Y.encodeStateAsUpdate(doc)).digest("hex");
}

function validateSharedCursor(cursor: { anchor: string; head: string } | null | undefined) {
  if (!cursor) return;
  try {
    Y.decodeRelativePosition(Buffer.from(cursor.anchor, "base64"));
    Y.decodeRelativePosition(Buffer.from(cursor.head, "base64"));
  } catch {
    throw new CommandError("invalid", "Shared cursor positions are invalid");
  }
}

async function readDiskDocument(
  sources: Pick<ReturnType<typeof createWorkspaceSourceController>, "forward">,
  workspaceID: string,
  userID: string,
  path: string,
  wakeCompute = true,
): Promise<DiskDocumentSnapshot> {
  const response = await sources.forward(
    workspaceID,
    userID,
    "read",
    new Request("http://kabiro.internal/shared", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
    false,
    wakeCompute,
  );
  if (!response.ok)
    throw new CommandError(
      response.status === 404 ? "not-found" : "unavailable",
      "Shared document source is unavailable",
    );
  const file = diskFileSchema.parse(await response.json());
  const bytes = Buffer.from(file.content, "base64");
  if (bytes.length > 2 << 20 || bytes.includes(0))
    throw new CommandError("invalid", "Shared editing supports UTF-8 text files up to 2 MiB");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { file, content, missing: false };
}

function missingDiskDocument(): DiskDocumentSnapshot {
  return {
    file: { version: "", content: "", kind: "file", size: 0, mtime: 0, ctime: 0 },
    content: "",
    missing: true,
  };
}

function reconcileDocumentWithDisk(
  persisted: PersistedSharedDocumentRow | undefined,
  current: DiskDocumentSnapshot,
  incomingEdits = false,
): SharedDocumentState {
  const doc = new Y.Doc();
  if (persisted) Y.applyUpdate(doc, persisted.state);
  else doc.getText("text").insert(0, current.content);
  const text = doc.getText("text");
  let phase: SharedDocumentState["phase"] = persisted?.syncState ?? "clean";
  let diskVersion = persisted?.diskVersion ?? current.file.version;
  let changed = !persisted;
  if (current.file.version !== diskVersion) {
    changed = true;
    if (text.toString() === current.content) {
      phase = "clean";
      diskVersion = current.file.version;
    } else if (phase !== "clean" || incomingEdits) {
      phase = "conflict";
    } else {
      doc.transact(() => {
        text.delete(0, text.length);
        text.insert(0, current.content);
      });
      diskVersion = current.file.version;
      phase = "clean";
    }
  }
  return { phase, doc, diskVersion, file: current.file, missing: current.missing, changed };
}

function applyClientDocumentUpdate(
  state: SharedDocumentState,
  updateBase64: string,
): SharedDocumentState {
  const before = state.doc.getText("text").toString();
  Y.applyUpdate(state.doc, Buffer.from(updateBase64, "base64"));
  if (state.doc.getText("text").toString() !== before && state.phase === "clean")
    return { ...state, phase: "dirty", changed: true };
  return { ...state, changed: true };
}

function applyIndexedDocumentEdits(
  state: SharedDocumentState,
  expectedRevision: string,
  edits: SharedDocumentEdit[],
): SharedDocumentState {
  if (documentRevision(state.doc) !== expectedRevision)
    throw new CommandError("conflict", "Shared document changed. Read it again before editing.");
  const text = state.doc.getText("text");
  for (const edit of edits) {
    if (edit.offset + edit.deleteCount > text.length)
      throw new CommandError("invalid", "Shared edit exceeds the document");
    text.delete(edit.offset, edit.deleteCount);
    text.insert(edit.offset, edit.text);
  }
  return state.phase === "clean" ? { ...state, phase: "dirty" } : state;
}

function prepareDocumentSave(state: SharedDocumentState, expectedRevision: string) {
  if (state.phase === "conflict")
    throw new CommandError(
      "conflict",
      "Saved source changed outside shared editing. Your shared buffer is retained. Resolve the disk conflict before saving.",
    );
  if (documentRevision(state.doc) !== expectedRevision)
    throw new CommandError(
      "conflict",
      "Shared edits arrived before Save. Synchronize and save again.",
    );
  return {
    version: state.diskVersion,
    contentBase64: Buffer.from(state.doc.getText("text").toString()).toString("base64"),
  };
}

function markDocumentSaved(
  state: SharedDocumentState,
  newDiskVersion: string,
): SharedDocumentState {
  return { ...state, phase: "clean", diskVersion: newDiskVersion };
}

function resolveDocumentConflict(
  state: SharedDocumentState,
  expectedRevision: string,
  expectedDiskVersion: string,
  choice: "keep-shared" | "use-saved",
): SharedDocumentState {
  if (
    documentRevision(state.doc) !== expectedRevision ||
    state.file.version !== expectedDiskVersion
  )
    throw new CommandError(
      "conflict",
      "Shared or saved source changed. Compare the current versions before deciding.",
    );
  if (choice === "use-saved") {
    const text = state.doc.getText("text");
    state.doc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, Buffer.from(state.file.content, "base64").toString("utf8"));
    });
    return { ...state, phase: "clean", diskVersion: state.file.version };
  }
  return { ...state, phase: "dirty", diskVersion: state.file.version };
}

async function writeDiskDocument(
  sources: Pick<ReturnType<typeof createWorkspaceSourceController>, "forward">,
  workspaceID: string,
  userID: string,
  path: string,
  payload: { version: string; contentBase64: string },
) {
  const response = await sources.forward(
    workspaceID,
    userID,
    "write",
    new Request("http://kabiro.internal/shared-save", {
      method: "POST",
      body: JSON.stringify({
        path,
        version: payload.version,
        content: payload.contentBase64,
      }),
    }),
    true,
  );
  if (!response.ok)
    throw new CommandError(
      response.status === 409 ? "conflict" : "unavailable",
      "Shared Save was not confirmed. Your buffer is retained.",
    );
  return z
    .object({ version: z.string() })
    .loose()
    .parse(await response.json());
}

function formatSyncDocumentPayload(state: SharedDocumentState, vectorBase64: string) {
  return {
    update: Buffer.from(
      Y.encodeStateAsUpdate(
        state.doc,
        vectorBase64 ? Buffer.from(vectorBase64, "base64") : undefined,
      ),
    ).toString("base64"),
    vector: Buffer.from(Y.encodeStateVector(state.doc)).toString("base64"),
    revision: documentRevision(state.doc),
    dirty: state.phase !== "clean",
    conflict: state.phase === "conflict",
    diskVersion: state.file.version,
    diskMissing: state.missing,
  };
}

function formatReadDocumentPayload(path: string, state: SharedDocumentState) {
  return {
    path,
    content: state.doc.getText("text").toString(),
    savedContent: Buffer.from(state.file.content, "base64").toString("utf8"),
    diskVersion: state.file.version,
    diskMissing: state.missing,
    revision: documentRevision(state.doc),
    dirty: state.phase !== "clean",
    conflict: state.phase === "conflict",
  };
}

function encodeDocumentForPersistence(state: SharedDocumentState) {
  const yState = Buffer.from(Y.encodeStateAsUpdate(state.doc));
  if (yState.length > 8 << 20 || Buffer.byteLength(state.doc.getText("text").toString()) > 2 << 20)
    throw new CommandError(
      "invalid",
      "Shared document exceeds its size bound. Keep your local buffer.",
    );
  return {
    yState,
    diskVersion: state.diskVersion,
    syncState: state.phase,
  };
}

/** Yjs owns document merging and relative cursor positions. Kabiro owns identity, access and saved source. */
export function createWorkspaceCollaboration(
  database: ReturnType<typeof createDatabase>,
  sources: Pick<ReturnType<typeof createWorkspaceSourceController>, "forward">,
) {
  const room = new CollaborationPresenceRoom(database);
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  const authorizeIn = async (
    sql: DatabaseTransaction,
    workspaceID: string,
    userID: string,
    write = false,
  ) => {
    const [workspace] = await drizzleTransaction(sql)
      .select({ changeID: developmentWorkspace.changeId })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (workspace?.changeID) await lockChangeWriterIn(sql, workspace.changeID);
    const access = await workspaceAuthorityIn(sql, workspaceID, userID, write);
    if (!access.collaborative)
      throw new CommandError("conflict", "Enable shared editing for this Workspace first");
    if (write) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    let canWrite = false;
    if (access.permission === "collaborate") {
      try {
        await workspaceWriteAuthorityIn(sql, workspaceID, userID);
        canWrite = true;
      } catch (cause) {
        if (!(cause instanceof CommandError) || cause.code !== "conflict") throw cause;
      }
    }
    return { ...access, canWrite };
  };
  const authorize = (workspaceID: string, userID: string, write = false) =>
    database.client.begin((sql) => authorizeIn(sql, workspaceID, userID, write));

  async function locked<T>(workspaceID: string, path: string, run: () => Promise<T>) {
    if (closed) throw new CommandError("unavailable", "Kabiro is stopping");
    const task = withAdvisoryLock(database, `shared-document:${workspaceID}:${path}`, () => run());
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
    }
  }

  async function load(
    workspaceID: string,
    userID: string,
    path: string,
    incomingEdits = false,
    wakeCompute = true,
  ): Promise<SharedDocumentState> {
    const [row] = await database.db
      .select({
        state: workspaceSharedDocument.yState,
        diskVersion: workspaceSharedDocument.diskVersion,
        syncState: workspaceSharedDocument.syncState,
      })
      .from(workspaceSharedDocument)
      .where(
        and(
          eq(workspaceSharedDocument.workspaceId, workspaceID),
          eq(workspaceSharedDocument.path, path),
        ),
      );
    const decodedRow = row ? { ...row, state: await readBinaryBlob(row.state) } : undefined;
    const current = await readDiskDocument(sources, workspaceID, userID, path, wakeCompute).catch(
      (cause) => {
        if (decodedRow && cause instanceof CommandError && cause.code === "not-found")
          return missingDiskDocument();
        throw cause;
      },
    );
    return reconcileDocumentWithDisk(decodedRow, current, incomingEdits);
  }

  async function encodeStoredDocument(state: SharedDocumentState) {
    const encoded = encodeDocumentForPersistence(state);
    const storedYState = await storeBinaryBlob("workspace-collab", encoded.yState, {
      minBytes: 4096,
    });
    return {
      ...encoded,
      yState: Buffer.from(storedYState.buffer, storedYState.byteOffset, storedYState.byteLength),
    };
  }

  async function persistDocument(
    workspaceID: string,
    path: string,
    document: Awaited<ReturnType<typeof encodeStoredDocument>>,
    sql: DatabaseTransaction | typeof database.client = database.client,
  ) {
    await drizzleTransaction(sql)
      .insert(workspaceSharedDocument)
      .values({ workspaceId: workspaceID, path, ...document })
      .onConflictDoUpdate({
        target: [workspaceSharedDocument.workspaceId, workspaceSharedDocument.path],
        set: { ...document, updatedAt: query`now()` },
      });
  }

  async function persist(
    workspaceID: string,
    path: string,
    state: SharedDocumentState,
    sql: DatabaseTransaction | typeof database.client = database.client,
  ) {
    const document = await encodeStoredDocument(state);
    await persistDocument(workspaceID, path, document, sql);
  }

  async function persistAuthorized(
    workspaceID: string,
    userID: string,
    path: string,
    state: SharedDocumentState,
    write: boolean,
    afterPersist?: (sql: DatabaseTransaction) => Promise<void>,
  ) {
    const document = await encodeStoredDocument(state);
    await database.client.begin(async (sql) => {
      await authorizeIn(sql, workspaceID, userID, write);
      await persistDocument(workspaceID, path, document, sql);
      if (afterPersist) await afterPersist(sql);
    });
  }

  async function withLoadedDocument<T>(
    workspaceID: string,
    userID: string,
    path: string,
    options: { write?: boolean; incomingEdits?: boolean; wakeCompute?: boolean },
    run: (loaded: SharedDocumentState, access: Awaited<ReturnType<typeof authorize>>) => Promise<T>,
  ): Promise<T> {
    return locked(workspaceID, path, async () => {
      const access = await authorize(workspaceID, userID, options.write);
      const loaded = await load(
        workspaceID,
        userID,
        path,
        options.incomingEdits,
        options.wakeCompute,
      );
      try {
        return await run(loaded, access);
      } finally {
        loaded.doc.destroy();
      }
    });
  }

  return {
    async enable(userID: string, workspaceID: string, commandID: string) {
      z.uuid().parse(commandID);
      z.uuid().parse(workspaceID);
      return database.client.begin(async (sql) => {
        const access = await workspaceWriteAuthorityIn(sql, workspaceID, userID);
        if (access.kind === "personal" && access.ownerID !== userID)
          throw new CommandError(
            "forbidden",
            "Only the owner enables personal Workspace collaboration",
          );
        const db = drizzleTransaction(sql);
        const dedupeKey = `workspace.collaboration_decision:${commandID}`;
        const [previous] = await db
          .select({ workspaceID: auditEvent.scopeId, actorID: auditEvent.actorId })
          .from(auditEvent)
          .where(eq(auditEvent.dedupeKey, dedupeKey));
        if (previous && (previous.workspaceID !== workspaceID || previous.actorID !== userID))
          throw new CommandError("conflict", "Collaboration decision identity differs");
        await db
          .insert(auditEvent)
          .values({
            id: commandID,
            kind: "workspace.collaboration_decision",
            scopeType: "workspace",
            scopeId: workspaceID,
            dedupeKey,
            actorId: userID,
            payload: { commandId: commandID },
          })
          .onConflictDoNothing();
        await db
          .update(developmentWorkspace)
          .set({ collaborationEnabled: true })
          .where(eq(developmentWorkspace.id, workspaceID));
        return { workspaceID, collaborative: true };
      });
    },
    async sync(actor: CollaborationActor, workspaceID: string, raw: unknown) {
      const input = sharedSyncInputSchema.parse(raw);
      validateSharedCursor(input.cursor);
      // The editor polls for remote edits/presence without a user action.
      // Preserve its buffer during Pause instead of turning every poll into Resume.
      return withLoadedDocument(
        workspaceID,
        actor.userID,
        input.path,
        { write: Boolean(input.update), incomingEdits: Boolean(input.update), wakeCompute: false },
        async (loaded, access) => {
          const next = input.update ? applyClientDocumentUpdate(loaded, input.update) : loaded;
          if (next.changed) {
            await persistAuthorized(
              workspaceID,
              actor.userID,
              input.path,
              next,
              Boolean(input.update),
            );
          }
          await room.touch(workspaceID, input.path, actor, input);
          const participants = await room.participants(workspaceID, actor.userID, input.path);
          return {
            ...formatSyncDocumentPayload(next, input.vector),
            canWrite: access.canWrite,
            participants,
            participantID: input.participantID,
          };
        },
      );
    },
    async save(userID: string, workspaceID: string, raw: unknown) {
      const input = sharedSaveInputSchema.parse(raw);
      return withLoadedDocument(
        workspaceID,
        userID,
        input.path,
        { write: true },
        async (loaded) => {
          const payload = prepareDocumentSave(loaded, input.revision);
          const file = await writeDiskDocument(sources, workspaceID, userID, input.path, payload);
          await persist(workspaceID, input.path, markDocumentSaved(loaded, file.version));
          return file;
        },
      );
    },
    async read(userID: string, workspaceID: string, path: string) {
      sharedDocumentPathSchema.parse(path);
      return withLoadedDocument(workspaceID, userID, path, {}, async (loaded) => {
        if (loaded.changed) await persist(workspaceID, path, loaded);
        return formatReadDocumentPayload(path, loaded);
      });
    },
    async edit(actor: CollaborationActor, workspaceID: string, raw: unknown) {
      const input = sharedEditInputSchema.parse(raw);
      return withLoadedDocument(
        workspaceID,
        actor.userID,
        input.path,
        { write: true },
        async (loaded) => {
          const updated = applyIndexedDocumentEdits(loaded, input.revision, input.edits);
          await persistAuthorized(workspaceID, actor.userID, input.path, updated, true);
          await room.touchAgentEdit(workspaceID, input.path, actor, updated.doc);
          return { path: input.path, revision: documentRevision(updated.doc), dirty: true };
        },
      );
    },
    async resolve(userID: string, workspaceID: string, raw: unknown) {
      const input = sharedResolveInputSchema.parse(raw);
      return locked(workspaceID, input.path, async () => {
        await authorize(workspaceID, userID, true);
        const dedupeKey = `workspace.shared_document_resolution:${input.requestID}`;
        const [previous] = await database.db
          .select({
            actorID: auditEvent.actorId,
            workspaceID: auditEvent.scopeId,
            payload: auditEvent.payload,
          })
          .from(auditEvent)
          .where(eq(auditEvent.dedupeKey, dedupeKey));
        if (previous) {
          if (
            previous.actorID !== userID ||
            previous.workspaceID !== workspaceID ||
            previous.payload["path"] !== input.path ||
            previous.payload["choice"] !== input.choice ||
            previous.payload["documentRevision"] !== input.revision ||
            previous.payload["diskVersion"] !== input.diskVersion
          )
            throw new CommandError(
              "conflict",
              "Resolution identity already records another decision",
            );
          return previous.payload["result"];
        }
        const loaded = await load(workspaceID, userID, input.path);
        try {
          const resolved = resolveDocumentConflict(
            loaded,
            input.revision,
            input.diskVersion,
            input.choice,
          );
          const result = {
            path: input.path,
            revision: documentRevision(resolved.doc),
            dirty: resolved.phase !== "clean",
            conflict: false,
          };
          await persistAuthorized(workspaceID, userID, input.path, resolved, true, async (sql) => {
            await drizzleTransaction(sql)
              .insert(auditEvent)
              .values({
                id: input.requestID,
                kind: "workspace.shared_document_resolution",
                scopeType: "workspace",
                scopeId: workspaceID,
                dedupeKey,
                actorId: userID,
                payload: {
                  path: input.path,
                  choice: input.choice,
                  documentRevision: input.revision,
                  diskVersion: input.diskVersion,
                  result,
                },
              });
          });
          return result;
        } finally {
          loaded.doc.destroy();
        }
      });
    },
    participants: (workspaceID: string, userID: string, path?: string) =>
      room.participants(workspaceID, userID, path),
    revoke: (workspaceID: string, userID: string) => room.revoke(workspaceID, userID),
    async assertSaved(workspaceID: string) {
      const [dirty] = await database.db
        .select({ path: workspaceSharedDocument.path })
        .from(workspaceSharedDocument)
        .where(
          and(
            eq(workspaceSharedDocument.workspaceId, workspaceID),
            ne(workspaceSharedDocument.syncState, "clean"),
          ),
        )
        .limit(1);
      if (dirty)
        throw new CommandError(
          "conflict",
          "Save or resolve shared documents before submitting the saved checkout.",
        );
    },
    async close() {
      closed = true;
      await Promise.allSettled([...pending]);
      room.clear();
    },
  };
}
