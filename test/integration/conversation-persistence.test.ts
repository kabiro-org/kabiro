import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDatabase } from "#db/client";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  activateCodingContextIn,
  appendConversationEntry,
  archiveContextIn,
  contextCommandIn,
  contextIn,
  contextsIn,
  contextTranscriptIn,
  ensureConversationIn,
  findConversation,
  insertContextIn,
  lockConversation,
  readConversation,
  readConversationEntries,
} from "../../apps/kabiro/src/agents/conversations/store";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

let server: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  server = await ownedPostgresServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
}, 60_000);

async function withDatabase(
  run: (owned: {
    database: ReturnType<typeof createDatabase>;
    userID: string;
    otherID: string;
    projectID: string;
    ticketID: string;
    changeID: string;
    revisionID: string;
    conversationID: string;
    addResearch: (
      tx: Parameters<typeof insertContextIn>[0],
      id: string,
      title: string,
      extra?: { commandID?: string; previousContextID?: string | null; original?: boolean },
    ) => Promise<unknown>;
  }) => Promise<void>,
) {
  if (!server) throw new Error("Owned PostgreSQL server is required");
  const { identity } = server;
  await withOwnedResource(
    () => ownedTestDatabase(identity, crypto.randomUUID()),
    async (target) => {
      const previousURL = process.env["DATABASE_URL"];
      process.env["DATABASE_URL"] = target.url;
      const database = createDatabase(3);
      if (previousURL === undefined) delete process.env["DATABASE_URL"];
      else process.env["DATABASE_URL"] = previousURL;
      const [otherID, changeID, revisionID] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ];
      try {
        const seeded = await database.client.begin(async (tx) => {
          const graph = await seedProjectGraph(tx, {
            userName: "Conversation fixture",
            projectName: "Conversation fixture",
            membership: { role: "developer", manageProject: false },
            ticket: { title: "Conversation fixture" },
          });
          await tx`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${otherID},'Conversation fixture',${`${otherID}@conversation.test`},true)`;
          await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${graph.projectId},${otherID},'developer',${graph.userId})`;
          const content = canonicalRequirementContent({
            summary: "Conversation persistence",
            acceptanceCriteria: ["Retain exact history"],
            nonGoals: [],
          });
          await tx`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
            VALUES(${revisionID},${graph.ticketId ?? ""},'requirement',1,${content},${createHash("sha256").update(content).digest("hex")},${graph.userId})`;
          await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${graph.userId},requirement_approved_at=now() WHERE id=${graph.ticketId ?? ""}`;
          await tx`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
            VALUES(${changeID},${graph.projectId},${graph.ticketId ?? ""},${revisionID},${`kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`},${"a".repeat(40)},'starting',${graph.userId})`;
          return graph;
        });
        const ticketID = seeded.ticketId ?? "";
        const conversation = await database.client.begin((tx) =>
          ensureConversationIn(tx, seeded.projectId, ticketID, seeded.userId),
        );
        expect(conversation.mode).toBe("build");
        await run({
          database,
          userID: seeded.userId,
          otherID,
          projectID: seeded.projectId,
          ticketID,
          changeID,
          revisionID,
          conversationID: conversation.id,
          addResearch: (tx, id, title, extra = {}) =>
            insertContextIn(tx, {
              id,
              conversationID: conversation.id,
              commandID: crypto.randomUUID(),
              createdBy: seeded.userId,
              kind: "research",
              mode: "plan",
              title,
              ...extra,
            }),
        });
      } finally {
        await database.client.end({ timeout: 2 });
      }
    },
  );
}

const message = (body: string, createdBy: string, contextId?: string) => ({
  kind: "user-message" as const,
  actor: "user" as const,
  mode: "build" as const,
  body,
  payload: { retained: true },
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdBy,
  ...(contextId ? { contextId } : {}),
});

test("PostgreSQL retains exact contexts, replay receipts, original history and API timestamp strings", async () => {
  await withDatabase(
    async ({ database, conversationID, userID, otherID, projectID, changeID, addResearch }) => {
      const original = crypto.randomUUID(),
        coding = crypto.randomUUID(),
        research = crypto.randomUUID(),
        commandID = crypto.randomUUID();
      const archive = {
        session: { id: "exact-original-session" },
        transcript: { messages: ["Retained"] },
      };
      const citations = [
        {
          source: "code" as const,
          id: crypto.randomUUID(),
          label: "Source",
          reference: 1,
          path: "README.md",
          commitSha: "a".repeat(40),
        },
      ];
      const entry = await database.client.begin(async (tx) => {
        const saved = await appendConversationEntry(tx, conversationID, {
          ...message("Original\n  authored question", userID),
          citations,
        });
        await insertContextIn(tx, {
          id: original,
          conversationID,
          commandID: crypto.randomUUID(),
          createdBy: userID,
          kind: "coding",
          mode: "build",
          title: "Original fallback",
          changeID,
          nativeSessionID: archive.session.id,
          original: true,
          archive,
        });
        await insertContextIn(tx, {
          id: coding,
          conversationID,
          commandID,
          createdBy: userID,
          kind: "coding",
          mode: "build",
          title: "Coding fallback",
          changeID,
          nativeSessionID: "exact-next-session",
          previousContextID: original,
        });
        await addResearch(tx, research, "Research fallback");
        await activateCodingContextIn(tx, conversationID, coding);
        return saved;
      });
      expect(typeof entry.createdAt).toBe("string");
      expect(entry.createdAt).toBe(new Date(entry.createdAt).toISOString());
      expect(entry.citations).toEqual(citations);
      expect(await readConversationEntries(database, conversationID, original)).toEqual([entry]);
      expect(await readConversationEntries(database, conversationID, coding)).toEqual([]);
      expect(await contextTranscriptIn(database.client, conversationID)).toEqual({
        transcript: archive.transcript,
      });
      expect(
        await database.client.begin((tx) => contextIn(tx, conversationID, coding)),
      ).toMatchObject({
        id: coding,
        nativeSessionID: "exact-next-session",
        kind: "coding",
      });
      expect(await readConversation(database, conversationID, research)).toMatchObject({
        contextId: research,
        mode: "plan",
        version: 1,
        activeCodingContextId: coding,
      });
      expect(await readConversation(database, conversationID, coding)).toMatchObject({
        contextId: coding,
        mode: "build",
        version: 1,
      });
      await database.client.begin(async (tx) => {
        const command = {
          conversationID,
          commandID,
          createdBy: userID,
          kind: "coding" as const,
          changeID,
          previousContextID: original,
        };
        expect(await contextCommandIn(tx, command)).toBe(coding);
        for (const invalid of [
          { ...command, conversationID: crypto.randomUUID() },
          { ...command, createdBy: otherID },
          { ...command, kind: "research" as const },
          { ...command, changeID: crypto.randomUUID() },
          { ...command, previousContextID: null },
        ])
          await expect(contextCommandIn(tx, invalid)).rejects.toMatchObject({ code: "conflict" });
        expect(await lockConversation(tx, conversationID, coding)).toBeUndefined();
        expect(await lockConversation(tx, conversationID, research)).toMatchObject({
          mode: "plan",
          version: 1,
        });
      });
      const personal = await database.client.begin((tx) =>
        ensureConversationIn(tx, projectID, undefined, otherID),
      );
      await expect(readConversationEntries(database, personal.id, coding)).rejects.toMatchObject({
        code: "not-found",
      });
      expect(await contextTranscriptIn(database.client, personal.id, coding)).toBeUndefined();
      await expect(
        database.client.begin((tx) => archiveContextIn(tx, personal.id, coding, archive)),
      ).rejects.toMatchObject({
        code: "conflict",
      });
      const [archived] = await database.client`
        SELECT el->'archivedSession' AS archived_session, el->'transcript' AS transcript
        FROM kabiro.ticket_conversation, jsonb_array_elements(contexts) AS el
        WHERE id=${conversationID} AND el->>'id'=${original}`;
      expect(archived).toEqual({
        archived_session: archive.session,
        transcript: archive.transcript,
      });
      const contexts = await database.client.begin((tx) => contextsIn(tx, conversationID));
      expect(contexts.map((r) => r.id)).toEqual([research, coding, original]);
      expect(contexts.at(-1)?.title).toBe("Original authored question");
      expect(
        contexts.every(
          (r) =>
            typeof r.createdAt === "string" && r.createdAt === new Date(r.createdAt).toISOString(),
        ),
      ).toBe(true);
    },
  );
});

test("PostgreSQL context titles prefer the earliest authored entry, then admitted input, then saved title", async () => {
  await withDatabase(
    async ({ database, conversationID, userID, projectID, ticketID, addResearch }) => {
      const inputContext = crypto.randomUUID(),
        entryContext = crypto.randomUUID(),
        emptyContext = crypto.randomUUID();
      await database.client.begin(async (tx) => {
        for (const id of [inputContext, entryContext, emptyContext])
          await addResearch(tx, id, "Saved fallback");
        for (const [index, text] of ["Earliest\n admitted input", "Later input"].entries())
          await tx`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,conversation_id,created_by,input,authority,state,meta,created_at)
          VALUES(${crypto.randomUUID()},${crypto.randomUUID()},${projectID},${ticketID},${conversationID},${userID},
            ${JSON.stringify({ kind: "project-message", contextId: inputContext, text })}::jsonb,
            '{"mode":"plan"}','completed',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb,${new Date(1000 + index).toISOString()})`;
        await appendConversationEntry(tx, conversationID, {
          ...message("Ignore agent reply", userID, entryContext),
          actor: "project-agent",
          kind: "agent-message",
        });
        await appendConversationEntry(
          tx,
          conversationID,
          message(`First\n  ${"x".repeat(100)}`, userID, entryContext),
        );
        await appendConversationEntry(
          tx,
          conversationID,
          message("Second user entry", userID, entryContext),
        );
      });
      const rows = await database.client.begin((tx) => contextsIn(tx, conversationID));
      expect(rows.map((r) => r.title)).toEqual([
        "Saved fallback",
        `First ${"x".repeat(74)}`,
        "Earliest admitted input",
      ]);
      expect(await readConversationEntries(database, conversationID, entryContext)).toHaveLength(3);
    },
  );
});

test("PostgreSQL JSON-null archives persist as JSON null rather than SQL NULL", async () => {
  await withDatabase(async ({ database, conversationID, userID, changeID }) => {
    for (const insertNull of [true, false]) {
      const id = crypto.randomUUID();
      await database.client.begin(async (tx) => {
        await insertContextIn(tx, {
          id,
          conversationID,
          commandID: crypto.randomUUID(),
          createdBy: userID,
          kind: "coding",
          mode: "build",
          title: "Null archive",
          changeID,
          nativeSessionID: null,
          ...(insertNull ? { archive: { session: null, transcript: null } } : {}),
        });
        if (!insertNull)
          await archiveContextIn(tx, conversationID, id, { session: null, transcript: null });
      });
      const [row] = await database.client`SELECT (el->'archivedSession') IS NULL AS sql_null,
        jsonb_typeof(el->'archivedSession') AS session_type,jsonb_typeof(el->'transcript') AS transcript_type
        FROM kabiro.ticket_conversation, jsonb_array_elements(contexts) AS el
        WHERE id=${conversationID} AND el->>'id'=${id}`;
      expect(row).toEqual({ sql_null: false, session_type: "null", transcript_type: "null" });
    }
  });
});

test("PostgreSQL shares the caller's commit, rollback and nested savepoint connection", async () => {
  await withDatabase(async ({ database, conversationID, userID, addResearch }) => {
    const id = crypto.randomUUID();
    await expect(
      database.client.begin(async (tx) => {
        await addResearch(tx, id, "Rolled back context");
        await appendConversationEntry(tx, conversationID, message("Rolled back entry", userID, id));
        expect(await contextIn(tx, conversationID, id)).toMatchObject({ id });
        throw new Error("Owned outer rollback");
      }),
    ).rejects.toThrow("Owned outer rollback");
    expect(await contextTranscriptIn(database.client, conversationID, id)).toBeUndefined();
    await database.client.begin(async (tx) => {
      const [before] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await expect(
        tx.savepoint(async (nested) => {
          await addResearch(nested, id, "Savepoint context");
          await appendConversationEntry(nested, conversationID, message("Savepoint entry", userID));
          throw new Error("Owned savepoint rollback");
        }),
      ).rejects.toThrow("Owned savepoint rollback");
      expect(await contextTranscriptIn(tx, conversationID, id)).toBeUndefined();
      expect(
        (await appendConversationEntry(tx, conversationID, message("Committed entry", userID)))
          .ordinal,
      ).toBe(1);
      const [after] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      expect(after?.pid).toBe(before?.pid);
    });
    expect((await readConversationEntries(database, conversationID)).map((r) => r.body)).toEqual([
      "Committed entry",
    ]);
  });
});

test("PostgreSQL context and entry writers contend on one Conversation lock and allocate unique ordinals", async () => {
  await withDatabase(async ({ database, conversationID, userID, changeID, addResearch }) => {
    const entered = Promise.withResolvers<number>(),
      competing = Promise.withResolvers<number>(),
      release = Promise.withResolvers<void>();
    const first = database.client.begin(async (tx) => {
      await addResearch(tx, crypto.randomUUID(), "First context");
      const [session] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      if (!session) throw new Error("First connection missing");
      entered.resolve(session.pid);
      await release.promise;
      return appendConversationEntry(tx, conversationID, message("First writer", userID));
    });
    let second: Promise<unknown> | undefined;
    try {
      const firstPID = await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("First writer ended before reporting its connection");
        }),
      ]);
      second = database.client.begin(async (tx) => {
        const [session] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!session) throw new Error("Second connection missing");
        competing.resolve(session.pid);
        const entry = await appendConversationEntry(
          tx,
          conversationID,
          message("Second writer", userID),
        );
        await insertContextIn(tx, {
          id: crypto.randomUUID(),
          conversationID,
          commandID: crypto.randomUUID(),
          createdBy: userID,
          kind: "coding",
          mode: "build",
          title: "Second context",
          changeID,
          nativeSessionID: null,
        });
        return entry;
      });
      const secondPID = await Promise.race([
        competing.promise,
        second.then(() => {
          throw new Error("Second writer ended before reporting its connection");
        }),
      ]);
      expect(secondPID).not.toBe(firstPID);
      let blocked = false;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const [activity] = await database.client<{ waiting: boolean }[]>`
          SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=${secondPID}`;
        if (activity?.waiting) {
          blocked = true;
          break;
        }
        await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
    await first;
    await second;
    expect(
      (await readConversationEntries(database, conversationID)).map((r) => [r.ordinal, r.body]),
    ).toEqual([
      [1, "First writer"],
      [2, "Second writer"],
    ]);
    expect(
      (await database.client.begin((tx) => contextsIn(tx, conversationID))).map((r) => [
        r.ordinal,
        r.kind,
      ]),
    ).toEqual([
      [2, "coding"],
      [1, "research"],
    ]);
  });
}, 15_000);

test("PostgreSQL ensure preserves personal lookup, no-Change mode and explicit membership authorization", async () => {
  await withDatabase(async ({ database, userID, otherID, projectID, ticketID, conversationID }) => {
    const ensure = (ticket: string | undefined, actor: string) =>
      database.client.begin((tx) => ensureConversationIn(tx, projectID, ticket, actor));
    const personal = await ensure(undefined, userID);
    expect(personal).toMatchObject({
      projectId: projectID,
      ticketId: null,
      mode: "plan",
      version: 1,
    });
    expect(await findConversation(database, projectID, undefined, otherID)).toBeUndefined();
    expect(await findConversation(database, projectID, undefined, userID)).toMatchObject({
      id: personal.id,
    });
    expect(await findConversation(database, projectID, ticketID, otherID)).toMatchObject({
      id: conversationID,
    });
    expect((await ensure(undefined, userID)).id).toBe(personal.id);
    const freshTicket = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${freshTicket},${projectID},'No Change',${userID})`;
    expect(await ensure(freshTicket, userID)).toMatchObject({ mode: "plan" });
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID} AND user_id=${otherID}`;
    await expect(ensure(ticketID, otherID)).rejects.toMatchObject({ code: "not-found" });
    await expect(ensure(crypto.randomUUID(), userID)).rejects.toMatchObject({ code: "not-found" });
  });
});

test("PostgreSQL refuses new shared conversations while unversioned Coding turns remain unresolved", async () => {
  await withDatabase(
    async ({ database, userID, projectID, ticketID, changeID, revisionID, conversationID }) => {
      await database.client`DELETE FROM kabiro.ticket_conversation WHERE id=${conversationID}`;
      for (const state of ["pending", "dispatching", "running", "uncertain"] as const) {
        await expect(
          database.client.begin(async (tx) => {
            await tx`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,meta)
            VALUES(${crypto.randomUUID()},${crypto.randomUUID()},${projectID},${ticketID},${changeID},${userID},'{"kind":"change-prompt"}',
              ${JSON.stringify({ mode: "build", requirementRevisionId: revisionID })}::jsonb,${state},
              ${state === "uncertain" ? null : crypto.randomUUID()},${state === "uncertain" ? null : new Date(Date.now() + 60_000).toISOString()},${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
            await expect(
              ensureConversationIn(tx, projectID, ticketID, userID),
            ).rejects.toMatchObject({ code: "conflict" });
            expect(await findConversation(database, projectID, ticketID, userID)).toBeUndefined();
            throw new Error("Owned unresolved turn rollback");
          }),
        ).rejects.toThrow("Owned unresolved turn rollback");
      }
      expect(
        await database.client.begin((tx) => ensureConversationIn(tx, projectID, ticketID, userID)),
      ).toMatchObject({
        mode: "build",
      });
    },
  );
});

test("PostgreSQL caps retained archived contexts to 10 while never dropping active or research contexts", async () => {
  await withDatabase(async ({ database, conversationID, userID, changeID, addResearch }) => {
    const researchID = crypto.randomUUID();
    const codingIDs = Array.from({ length: 13 }, () => crypto.randomUUID());
    await database.client.begin(async (tx) => {
      await addResearch(tx, researchID, "Pinned research");
      for (const [index, id] of codingIDs.entries()) {
        await insertContextIn(tx, {
          id,
          conversationID,
          commandID: crypto.randomUUID(),
          createdBy: userID,
          kind: "coding",
          mode: "build",
          title: `Coding ${index + 1}`,
          changeID,
          nativeSessionID: `ses_${index + 1}`,
          previousContextID: index > 0 ? (codingIDs[index - 1] ?? null) : null,
          original: index === 0,
        });
        await activateCodingContextIn(tx, conversationID, id);
        if (index < codingIDs.length - 1) {
          await archiveContextIn(tx, conversationID, id, {
            session: {
              opencode_session_id: `ses_${index + 1}`,
              active_turn_id: crypto.randomUUID(),
            },
            transcript: { messages: [`turn-${index + 1}`] },
          });
        }
      }
    });
    const activeID = codingIDs.at(-1);
    if (!activeID) throw new Error("Missing active coding context ID");
    const listed = await database.client.begin((tx) => contextsIn(tx, conversationID));
    const listedIDs = listed.map((item) => item.id);
    // 1 research + 10 retained archived + 1 active coding = 12 total contexts.
    expect(listedIDs).toHaveLength(12);
    expect(listedIDs).toContain(researchID);
    expect(listedIDs).toContain(activeID);
    // Oldest 2 archived coding contexts (indices 0 and 1) were evicted; indices 2..11 remain.
    expect(listedIDs).not.toContain(codingIDs[0]);
    expect(listedIDs).not.toContain(codingIDs[1]);
    for (const retainedID of codingIDs.slice(2)) {
      expect(listedIDs).toContain(retainedID);
    }
  });
});
