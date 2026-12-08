import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import { auditEvent, developmentWorkspace, workspaceSharedDocument } from "#db/schema";
import { createWorkspaceCollaboration } from "../../apps/kabiro/src/coding/workspace/collaboration";
import { createWorkspaceSharing } from "../../apps/kabiro/src/coding/workspace/sharing";
import { kabiroProcess } from "../fixtures/kabiro-process";

type CollabFixture = Awaited<ReturnType<typeof fixture>>;

const uid = () => crypto.randomUUID();
const encoded = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const version = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const process = await kabiroProcess();
  const database = process.connect();
  const sql = database.client;
  const [owner, guest, projectID, workspaceID] = [uid(), uid(), uid(), uid()];
  const sessions = new Map<string, string>();
  for (const [id, name] of [
    [owner, "Owner"],
    [guest, "Guest"],
  ] as const) {
    await sql`INSERT INTO auth."user"(id,name,email)VALUES(${id},${name},${`${id}@kabiro.invalid`})`;
    const sessionID = uid();
    sessions.set(id, sessionID);
    await sql`INSERT INTO auth.session(id,token,user_id,expires_at,created_at,updated_at,login_method,authenticated_at)
      VALUES(${sessionID},${uid()},${id},now()+interval '1 hour',now(),now(),'password',now())`;
  }
  await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${`shared-${projectID}`},'Shared editor','https://github.com/example/project','main','.kabiro/actor-template.json',${owner})`;
  for (const id of [owner, guest])
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)VALUES(${projectID},${id},'developer',${owner})`;
  await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by,collaboration_enabled)
    VALUES(${workspaceID},${projectID},'personal',${owner},'main',${"a".repeat(40)},${owner},true)`;
  const files = new Map([["file.txt", "original\n"]]);
  let writeBoundary: "disk CAS" | "lost Save acknowledgement" | undefined;
  let blockedRead:
    | { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
    | undefined;
  const source = {
    async forward(_workspaceID: string, _userID: string, action: string, request: Request) {
      const input = (await request.json()) as { path: string; content?: string; version?: string };
      const boundary = action === "write" ? writeBoundary : undefined;
      if (action === "write") writeBoundary = undefined;
      if (boundary === "disk CAS") files.set(input.path, "concurrent shell write\n");
      const previous = files.get(input.path);
      if (action === "read" && blockedRead) {
        const gate = blockedRead;
        blockedRead = undefined;
        gate.entered.resolve();
        await gate.release.promise;
      }
      if (previous === undefined && !(action === "write" && input.version === ""))
        return new Response(null, { status: 404 });
      if (action === "write") {
        if ((previous === undefined ? "" : version(previous)) !== input.version)
          return new Response(null, { status: 409 });
        files.set(input.path, Buffer.from(input.content ?? "", "base64").toString());
        if (boundary === "lost Save acknowledgement")
          throw Error("Owned Save acknowledgement lost");
      }
      const text = files.get(input.path) ?? "";
      return Response.json({
        kind: "file",
        size: Buffer.byteLength(text),
        mtime: 1,
        ctime: 1,
        version: version(text),
        content: Buffer.from(text).toString("base64"),
      });
    },
  };
  let collaboration = createWorkspaceCollaboration(database, source);
  const sharing = createWorkspaceSharing(database, (w, u) => collaboration.revoke(w, u));
  const share = (permission: "observe" | "collaborate" | null, expectedVersion: number) =>
    sharing.decide(owner, {
      commandID: uid(),
      workspaceID,
      userID: guest,
      permission,
      expectedVersion,
    });
  await share("collaborate", 0);
  const actor = (userID: string, kind: "person" | "agent" = "person") => ({
    userID,
    sessionID: sessions.get(userID) ?? "",
    kind,
  });
  const clients = new Map<Y.Doc, { participantID: string; vector: Uint8Array | undefined }>();
  async function sync(userID: string, doc: Y.Doc, push = true) {
    let client = clients.get(doc);
    if (!client) {
      client = { participantID: uid(), vector: undefined };
      clients.set(doc, client);
    }
    const update = client.vector && push ? Y.encodeStateAsUpdate(doc, client.vector) : undefined;
    const result = await collaboration.sync(actor(userID), workspaceID, {
      path: "file.txt",
      participantID: client.participantID,
      clientID: doc.clientID,
      vector: encoded(Y.encodeStateVector(doc)),
      ...(update && update.length > 2 ? { update: encoded(update) } : {}),
    });
    Y.applyUpdate(doc, Buffer.from(result.update, "base64"));
    client.vector = Buffer.from(result.vector, "base64");
    return result;
  }
  return {
    database,
    sql,
    owner,
    guest,
    projectID,
    workspaceID,
    files,
    share,
    actor,
    sync,
    read: (userID = owner) => collaboration.read(userID, workspaceID, "file.txt"),
    save: (revision: string, userID = owner) =>
      collaboration.save(userID, workspaceID, { path: "file.txt", revision }),
    interruptNextWrite(boundary: NonNullable<typeof writeBoundary>) {
      writeBoundary = boundary;
    },
    get collaboration() {
      return collaboration;
    },
    blockNextRead() {
      const gate = {
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      };
      blockedRead = gate;
      return gate;
    },
    async restart() {
      await collaboration.close();
      collaboration = createWorkspaceCollaboration(database, source);
    },
    async dispose() {
      await collaboration.close();
      for (const doc of clients.keys()) doc.destroy();
      await sql.end({ timeout: 2 });
      await process.dispose();
    },
  };
}

const run = (name: string, fn: (f: CollabFixture) => Promise<void>) =>
  test(name, async () => {
    const f = await fixture();
    try {
      await fn(f);
    } finally {
      await f.dispose();
    }
  }, 30_000);

run(
  "concurrent Yjs editor buffers converge and survive the owner's disconnect and Kabiro restart",
  async (f) => {
    const [owner, guest] = [new Y.Doc(), new Y.Doc()];
    await f.sync(f.owner, owner);
    await f.sync(f.guest, guest);
    owner.getText("text").insert(0, "owner ");
    guest.getText("text").insert(0, "guest ");
    await Promise.all([f.sync(f.owner, owner), f.sync(f.guest, guest)]);
    await f.sync(f.owner, owner);
    await f.sync(f.guest, guest);
    expect(owner.getText("text").toString()).toBe(guest.getText("text").toString());
    expect(owner.getText("text").toString()).toContain("owner ");
    expect(owner.getText("text").toString()).toContain("guest ");
    expect(f.files.get("file.txt")).toBe("original\n");
    const [stored] = await f.database.db
      .select({ state: workspaceSharedDocument.yState })
      .from(workspaceSharedDocument)
      .where(
        and(
          eq(workspaceSharedDocument.workspaceId, f.workspaceID),
          eq(workspaceSharedDocument.path, "file.txt"),
        ),
      );
    const [native] = await f.sql<{ hex: string; type: string }[]>`
    SELECT encode(y_state,'hex') AS hex,pg_typeof(y_state)::text AS type
    FROM kabiro.workspace_shared_document WHERE workspace_id=${f.workspaceID} AND path='file.txt'`;
    expect(native?.type).toBe("bytea");
    expect(Buffer.isBuffer(stored?.state)).toBe(true);
    expect(stored?.state.toString("hex")).toBe(native?.hex);
    const restored = new Y.Doc();
    try {
      if (!stored) throw Error("Persisted Yjs state missing");
      Y.applyUpdate(restored, stored.state);
      expect(restored.getText("text").toString()).toBe(owner.getText("text").toString());
    } finally {
      restored.destroy();
    }
    await f.restart();
    guest.getText("text").insert(guest.getText("text").length, "after disconnect\n");
    const observed = await f.sync(f.guest, guest);
    expect(observed.dirty).toBe(true);
    await f.save(observed.revision, f.guest);
    expect(f.files.get("file.txt")).toBe(guest.getText("text").toString());
  },
);

run("external disk writes conflict without discarding the shared unsaved document", async (f) => {
  const doc = new Y.Doc();
  await f.sync(f.owner, doc);
  doc.getText("text").insert(0, "unsaved ");
  await f.sync(f.owner, doc);
  f.files.set("file.txt", "external formatter\n");
  const conflict = await f.sync(f.owner, doc);
  expect(conflict.conflict).toBe(true);
  expect(doc.getText("text").toString()).toContain("unsaved ");
  await expect(f.save(conflict.revision)).rejects.toThrow("outside shared editing");
  expect(f.files.get("file.txt")).toBe("external formatter\n");
  await expect(f.collaboration.assertSaved(f.workspaceID)).rejects.toThrow("Save or resolve");
  const observed = await f.read();
  const decision = {
    requestID: uid(),
    path: "file.txt",
    revision: observed.revision,
    diskVersion: observed.diskVersion,
    choice: "keep-shared" as const,
  };
  const resolved = await f.collaboration.resolve(f.owner, f.workspaceID, decision);
  expect(await f.collaboration.resolve(f.owner, f.workspaceID, decision)).toEqual(resolved);
  await expect(
    f.collaboration.resolve(f.owner, f.workspaceID, { ...decision, choice: "use-saved" }),
  ).rejects.toThrow("another decision");
  await expect(f.collaboration.resolve(f.guest, f.workspaceID, decision)).rejects.toThrow(
    "another decision",
  );
  expect(f.files.get("file.txt")).toBe("external formatter\n");
  await f.save((await f.read()).revision);
  expect(f.files.get("file.txt")).toContain("unsaved ");
  await f.collaboration.assertSaved(f.workspaceID);
});

test.each(["disk CAS", "lost Save acknowledgement"] as const)(
  "unconfirmed %s keeps the persisted buffer until disk is observed",
  async (boundary) => {
    const f = await fixture();
    const doc = new Y.Doc();
    try {
      await f.sync(f.owner, doc);
      doc.getText("text").insert(0, "retained draft ");
      const edited = await f.sync(f.owner, doc);
      f.interruptNextWrite(boundary);
      await expect(f.save(edited.revision)).rejects.toThrow(
        boundary === "disk CAS" ? "Save was not confirmed" : "Save acknowledgement lost",
      );
      const [stored] = await f.database.db
        .select({
          syncState: workspaceSharedDocument.syncState,
          diskVersion: workspaceSharedDocument.diskVersion,
        })
        .from(workspaceSharedDocument)
        .where(eq(workspaceSharedDocument.workspaceId, f.workspaceID));
      expect(stored).toEqual({ syncState: "dirty", diskVersion: version("original\n") });
      await f.restart();
      const observed = await f.read();
      expect(observed).toMatchObject({
        content: "retained draft original\n",
        conflict: boundary === "disk CAS",
        dirty: boundary === "disk CAS",
      });
      if (boundary === "disk CAS") {
        expect(f.files.get("file.txt")).toBe("concurrent shell write\n");
        await f.collaboration.resolve(f.owner, f.workspaceID, {
          requestID: uid(),
          path: "file.txt",
          revision: observed.revision,
          diskVersion: observed.diskVersion,
          choice: "use-saved",
        });
        expect((await f.read()).content).toBe("concurrent shell write\n");
      } else expect(f.files.get("file.txt")).toBe(observed.content);
      await f.collaboration.assertSaved(f.workspaceID);
    } finally {
      await f.dispose();
    }
  },
  30_000,
);

run(
  "observers and kicked collaborators cannot submit document updates and agent edits keep identity",
  async (f) => {
    const doc = new Y.Doc();
    await f.sync(f.guest, doc);
    const before = await f.read();
    await f.collaboration.edit(f.actor(f.owner, "agent"), f.workspaceID, {
      path: "file.txt",
      revision: before.revision,
      edits: [{ offset: 0, deleteCount: 0, text: "agent " }],
    });
    const peers = await f.collaboration.participants(f.workspaceID, f.owner);
    expect(peers.some((p) => p.kind === "agent" && p.name === "Owner · local agent")).toBe(true);
    await expect(
      f.collaboration.edit(f.actor(f.owner, "agent"), f.workspaceID, {
        path: "file.txt",
        revision: before.revision,
        edits: [{ offset: 0, deleteCount: 0, text: "again " }],
      }),
    ).rejects.toThrow("changed");
    await f.share("observe", 1);
    doc.getText("text").insert(0, "forbidden ");
    await expect(f.sync(f.guest, doc)).rejects.toThrow("observation only");
    await f.share(null, 2);
    await expect(f.sync(f.guest, doc, false)).rejects.toThrow("Workspace not found");
    expect((await f.read()).content).not.toContain("forbidden ");
  },
);

run(
  "collaboration enablement retains its exact decision and cannot be rebound to another owner",
  async (f) => {
    const [commandID, otherWorkspaceID] = [uid(), uid()];
    const result = await f.collaboration.enable(f.owner, f.workspaceID, commandID);
    expect(await f.collaboration.enable(f.owner, f.workspaceID, commandID)).toEqual(result);
    await expect(f.collaboration.enable(f.guest, f.workspaceID, uid())).rejects.toThrow(
      "Only the owner",
    );
    await f.database.db.insert(developmentWorkspace).values({
      id: otherWorkspaceID,
      projectId: f.projectID,
      kind: "personal",
      ownerUserId: f.guest,
      sourceBranch: "main",
      sourceRevision: "a".repeat(40),
      createdBy: f.guest,
    });
    await expect(f.collaboration.enable(f.guest, otherWorkspaceID, commandID)).rejects.toThrow(
      "decision identity differs",
    );
    expect(
      await f.database.db
        .select()
        .from(auditEvent)
        .where(eq(auditEvent.kind, "workspace.collaboration_decision")),
    ).toHaveLength(1);
    const [other] = await f.database.db
      .select({ enabled: developmentWorkspace.collaborationEnabled })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, otherWorkspaceID));
    expect(other?.enabled).toBe(false);
  },
);

run(
  "unsent client edits survive an external change and an externally deleted file can be explicitly restored",
  async (f) => {
    const doc = new Y.Doc();
    await f.sync(f.owner, doc);
    doc.getText("text").insert(0, "offline draft ");
    f.files.set("file.txt", "external source\n");
    expect((await f.sync(f.owner, doc)).conflict).toBe(true);
    expect(doc.getText("text").toString()).toBe("offline draft original\n");
    f.files.delete("file.txt");
    const missing = await f.read();
    expect(missing.diskMissing).toBe(true);
    expect(missing.content).toContain("offline draft");
    await f.collaboration.resolve(f.owner, f.workspaceID, {
      requestID: uid(),
      path: "file.txt",
      revision: missing.revision,
      diskVersion: missing.diskVersion,
      choice: "keep-shared",
    });
    await f.save((await f.read()).revision);
    expect(f.files.get("file.txt")).toBe("offline draft original\n");
  },
);

run(
  "revocation while a document is being read prevents the admitted update from being persisted later",
  async (f) => {
    const doc = new Y.Doc();
    await f.sync(f.guest, doc);
    doc.getText("text").insert(0, "revoked edit ");
    const gate = f.blockNextRead();
    const pending = f.sync(f.guest, doc);
    await gate.entered.promise;
    await f.share(null, 1);
    gate.release.resolve();
    await expect(pending).rejects.toThrow("Workspace not found");
    expect((await f.read()).content).toBe("original\n");
  },
);
