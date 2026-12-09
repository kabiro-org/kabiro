import { expect, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { mcpDigest } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import type { MCPSecret } from "../../apps/kabiro/src/integrations/mcp/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withMcpDb<T>(run: (db: Db) => Promise<T>, maxConnections?: number) {
  const f = await kabiroProcess(),
    db = f.connect(maxConnections);
  try {
    return await run(db);
  } finally {
    await db.client.end();
    await f.dispose();
  }
}

async function addUser(db: Db, name = "Owned MCP account", admin = false) {
  const id = uid();
  await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@mcp.test`},true)`;
  if (admin)
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
  return id;
}

async function addProject(db: Db, prefix: string, owner: string) {
  const id = uid();
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${id},${`${prefix}-${id}`},'Owned MCP Project','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${owner})`;
  return id;
}

test("MCP admission reads native writes and rolls back typed assignments in the caller's PostgreSQL transaction", async () => {
  await withMcpDb(async (db) => {
    const lib = createMCPLibrary(db);
    const u = await addUser(db, "Owned transaction manager", true);
    const pid = await addProject(db, "transaction", u);
    const convId = uid(),
      libId = uid(),
      revId = uid(),
      epoch = uid();
    const policyVer = 5_000_000_000;
    const content = {
      name: "Owned transaction source",
      description: "Read within the caller's transaction",
      endpoint: "https://source.example/mcp",
      provider: "custom",
      authentication: "none",
      roles: ["planning"],
    };
    const tools: MCPAssignment["tools"] = [
      {
        name: "read",
        description: "Owned transaction read",
        inputSchema: { type: "object", properties: {} },
        digest: "a".repeat(64),
        readOnlyHint: true,
      },
    ];
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${convId},${pid},${u})`;
    const { turn } = await createAgentTurnStore(db).admit(
      {
        kind: "project-message",
        commandId: uid(),
        projectId: pid,
        ticketId: null,
        conversationId: convId,
        createdBy: u,
        text: "Owned transaction-only admission",
      },
      { mode: "plan", conversationVersion: 1, modelId: "owned-no-inference" },
    );
    const rollback = new Error("Owned MCP transaction rollback");
    const admit = (fail: boolean) =>
      db.client.begin(async (sql) => {
        await sql`SET LOCAL statement_timeout='5s'`;
        await sql`INSERT INTO kabiro.library_item(id,kind,scope,owner_id) VALUES(${libId},'mcp','personal',${u})`;
        await sql`INSERT INTO kabiro.library_revision(id,kind,library_id,revision,content,content_digest,created_by) VALUES(${revId},'mcp',${libId},1,${JSON.stringify(content)}::jsonb,${mcpDigest(content)},${u})`;
        await sql`UPDATE kabiro.library_item SET connection_revision_id=${revId},connection_state='ready',connection_version=${policyVer},credential_epoch=${epoch},
          tools=${JSON.stringify(tools)}::jsonb,allowed_tools=${JSON.stringify(tools.map(({ name, digest }) => ({ name, digest })))}::jsonb,authorized_by=${u} WHERE kind='mcp' AND id=${libId}`;
        await sql`INSERT INTO kabiro.library_choice(id,kind,library_id,scope,context_id,user_id,role,state,revision_id,version,created_by)
          VALUES(${uid()},'mcp',${libId},'personal',${pid},${u},'planning','enable',${revId},1,${u})`;
        expect(await lib.connectionIn(sql, libId)).toMatchObject({
          version: policyVer,
          credentialEpoch: epoch,
          tools,
        });
        expect(await lib.revisionIn(sql, revId)).toMatchObject({
          libraryId: libId,
          revision: 1,
          content,
        });
        await lib.admitIn(sql, turn.id, pid, u, "planning");
        await lib.admitIn(sql, turn.id, pid, u, "planning");
        expect([
          ...(await sql`SELECT entry.key AS connection_id,(entry.value->>'policyVersion')::float8 AS policy_version,entry.value->'tools' AS tools FROM kabiro.agent_turn, LATERAL jsonb_each(COALESCE(meta->'admittedMcp', '{}'::jsonb)) AS entry WHERE id=${turn.id}`),
        ]).toEqual([{ connection_id: libId, policy_version: policyVer, tools }]);
        expect(await lib.assignments(turn.id)).toEqual([]);
        if (fail) throw rollback;
      });
    await expect(admit(true)).rejects.toBe(rollback);
    expect(await lib.assignments(turn.id)).toEqual([]);
    expect((await lib.view(u, pid)).entries).toEqual([]);
    await admit(false);
    expect(await lib.assignments(turn.id)).toEqual([
      {
        connectionId: libId,
        credentialEpoch: epoch,
        revisionId: revId,
        policyVersion: policyVer,
        tools,
        required: false,
      },
    ]);
  }, 2);
});

test("MCP saves fence replay digests and concurrent revisions without leaving partial rows", async () => {
  await withMcpDb(async (db) => {
    const lib = createMCPLibrary(db);
    const u = await addUser(db, "Owned revision author");
    const input = {
      libraryId: uid(),
      revisionId: uid(),
      expectedRevision: 0,
      scope: "personal",
      content: {
        name: "Owned revision source",
        description: "Fence the exact revision",
        endpoint: "https://source.example/mcp",
        provider: "custom",
        authentication: "none",
        roles: ["planning"],
      },
    };
    await lib.save(input, u);
    await lib.save(input, u);
    await expect(
      lib.save({ ...input, content: { ...input.content, name: "Changed replay" } }, u),
    ).rejects.toThrow("identity was reused");
    const foreignId = uid();
    await expect(lib.save({ ...input, libraryId: foreignId }, u)).rejects.toThrow(
      "identity was reused",
    );
    expect(
      await db.client`SELECT id FROM kabiro.library_item WHERE kind='mcp' AND id=${foreignId}`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.library_item WHERE kind='mcp' AND id=${foreignId} AND cover_key IS NOT NULL`,
    ).toHaveLength(0);
    const cands = ["First", "Second"].map((name) => ({
      ...input,
      revisionId: uid(),
      expectedRevision: 1,
      content: { ...input.content, name },
    }));
    const res = await Promise.allSettled(cands.map((v) => lib.save(v, u)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected")).toHaveLength(1);
    const entry = must((await lib.view(u)).entries[0]);
    expect(entry.revisions.map((r) => r.revision)).toEqual([2, 1]);
    expect(entry.revisions[1]).toMatchObject({
      id: input.revisionId,
      digest: mcpDigest(input.content),
    });
    for (const r of entry.revisions) expect(r.digest).toBe(mcpDigest(r.content));
  });
});

test("MCP credential recovery supersedes lost writes after base-key, epoch, disconnect or authority changes", async () => {
  await withMcpDb(async (db) => {
    const stored = new Map<string, MCPSecret>();
    let requests = 0;
    const conns = createMCPConnections(
      db,
      {
        configured: true,
        read: async (k) => stored.get(k),
        create: async (k, v) => {
          stored.set(k, v);
          throw new Error("Lost owned write acknowledgement");
        },
      },
      "owned-recovery-key",
      "https://kabiro.example",
      async () => {
        requests++;
        throw new Error("Unsettled credentials must not dispatch");
      },
    );
    for (const change of ["base-key", "epoch", "disconnect", "authority"]) {
      const u = await addUser(db, "Owned recovery author");
      const libId = uid(),
        revId = uid(),
        cmdId = uid();
      await conns.library.save(
        {
          libraryId: libId,
          revisionId: revId,
          expectedRevision: 0,
          scope: "personal",
          content: {
            name: `Owned ${change} source`,
            description: "Reject a stale credential write",
            endpoint: "https://source.example/mcp",
            provider: "custom",
            authentication: "bearer",
            roles: ["planning"],
          },
        },
        u,
      );
      await expect(
        conns.connect(libId, u, {
          commandId: cmdId,
          revisionId: revId,
          expectedVersion: 0,
          token: "Owned unacknowledged token",
        }),
      ).rejects.toThrow("Could not connect");
      const [pending] = await db.client<
        Array<{ id: string; epoch: string; state: string }>
      >`SELECT id,payload->>'credentialEpoch' AS epoch,state FROM kabiro.operation WHERE kind='mcp.secret_write' AND scope_type='connection' AND scope_id=${libId}`;
      if (!pending) throw new Error("Owned credential write intent missing");
      expect(pending).toMatchObject({ epoch: cmdId, state: "intended" });
      if (change === "base-key")
        await db.client`UPDATE kabiro.library_item SET secret_key='owned-replacement' WHERE kind='mcp' AND id=${libId}`;
      else if (change === "epoch")
        await db.client`UPDATE kabiro.library_item SET credential_epoch=${uid()} WHERE kind='mcp' AND id=${libId}`;
      else if (change === "disconnect") await conns.library.disconnect(libId, u);
      else await db.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${u}`;
      const [before] =
        await db.client`SELECT secret_key,credential_epoch,connection_state FROM kabiro.library_item WHERE kind='mcp' AND id=${libId}`;
      if (!before) throw new Error("Owned recovery connection missing");
      await conns.recover();
      expect(
        (
          await db.client`SELECT state FROM kabiro.operation WHERE id=${pending.id} AND kind='mcp.secret_write'`
        )[0]?.["state"],
      ).toBe("superseded");
      expect([
        ...(await db.client`SELECT secret_key,credential_epoch,connection_state FROM kabiro.library_item WHERE kind='mcp' AND id=${libId}`),
      ]).toEqual([before]);
    }
    expect(requests).toBe(0);
    expect(stored.size).toBe(4);
  });
});

test("MCP library keeps private definitions private, grants exact read tools and fences changed or revoked access", async () => {
  await withMcpDb(async (db) => {
    const stored = new Map<string, MCPSecret>();
    let calls = 0,
      changed = false;
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Owned MCP fixture", version: "1.0.0" });
      server.registerTool(
        "read_issue",
        {
          description: changed ? "Changed schema contract" : "Read an issue",
          inputSchema: z.object({ id: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ id }) => {
          calls++;
          return { content: [{ type: "text", text: `Owned issue ${id}` }] };
        },
      );
      server.registerTool(
        "delete_issue",
        { description: "Delete an issue", inputSchema: z.object({ id: z.string() }) },
        async () => {
          throw new Error("A write tool must never run");
        },
      );
      return server;
    });
    const conns = createMCPConnections(
      db,
      {
        configured: true,
        read: async (k) => stored.get(k),
        create: async (k, v) => {
          stored.set(k, v);
        },
      },
      "owned-mcp-signing-key",
      "https://kabiro.example",
      async (url, init) => handler.fetch(new Request(url, init)),
    );
    const lib = conns.library;
    const conn = (id: string) => db.client.begin((sql) => lib.connectionIn(sql, id));
    try {
      const mgr = await addUser(db, "Owned MCP account", true);
      const author = await addUser(db);
      const other = await addUser(db);
      const pid = await addProject(db, "mcp", mgr);
      const foreign = await addProject(db, "mcp", mgr);
      for (const id of [pid, foreign])
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${author},'product-contributor',false,${mgr})`;

      const content = {
        name: "Owned source",
        description: "Read our issues",
        endpoint: "https://mcp.example/mcp",
        authentication: "bearer",
        provider: "custom",
        roles: ["planning", "build"],
      };
      const personal = {
        libraryId: uid(),
        revisionId: uid(),
        expectedRevision: 0,
        scope: "personal",
        content,
      };
      await lib.save(personal, author);
      await lib.save(personal, author);
      expect((await lib.view(author, foreign)).entries).toHaveLength(1);
      expect((await lib.view(other)).entries).toHaveLength(0);
      await expect(lib.save({ ...personal, scope: "system" }, author)).rejects.toThrow("Manager");
      await expect(
        lib.save(
          {
            ...personal,
            revisionId: uid(),
            content: { ...content, endpoint: "http://unsafe.example" },
          },
          author,
        ),
      ).rejects.toThrow();

      const libId = uid(),
        revId = uid();
      await lib.save(
        { libraryId: libId, revisionId: revId, expectedRevision: 0, scope: "system", content },
        mgr,
      );
      const cmd = {
        commandId: uid(),
        revisionId: revId,
        expectedVersion: 0,
        token: "owned-secret-token",
      };
      expect(await conns.connect(libId, mgr, cmd)).toEqual({ authorizationUrl: null });
      await expect(
        conns.connect(libId, mgr, { ...cmd, token: "different-owned-key" }),
      ).rejects.toThrow("identity was reused");
      expect(await conns.connect(libId, mgr, cmd)).toEqual({ authorizationUrl: null });
      expect(calls).toBe(0);

      const full = await conn(libId);
      expect(full.state).toBe("review");
      const read = must(full.tools.find((t) => t.name === "read_issue"));
      await expect(
        lib.review(libId, mgr, full.version, [{ name: "read_issue", digest: "wrong" }]),
      ).rejects.toThrow();
      await lib.review(libId, mgr, full.version, [{ name: read.name, digest: read.digest }]);
      let asgn: MCPAssignment = {
        connectionId: libId,
        credentialEpoch: full.credentialEpoch,
        revisionId: revId,
        policyVersion: full.version + 1,
        tools: [read],
        required: true,
      };
      const call = (name = "read_issue") =>
        conns.call(
          asgn,
          pid,
          author,
          name,
          { id: "42" },
          async () => {},
          new AbortController().signal,
        );
      await expect(call()).rejects.toThrow("not been granted");
      await lib.grant(libId, pid, mgr, true, full.version + 1);

      const conv = uid();
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,mode,created_by) VALUES(${conv},${pid},'plan',${author})`;
      await lib.choose(
        {
          libraryId: libId,
          revisionId: revId,
          scope: "project",
          projectId: pid,
          role: "planning",
          state: "required",
          expectedVersion: 0,
        },
        mgr,
      );
      await lib.choose(
        {
          libraryId: libId,
          revisionId: revId,
          scope: "personal",
          projectId: pid,
          role: "planning",
          state: "disable",
          expectedVersion: 0,
        },
        author,
      );
      const admitted = await createAgentTurnStore(db).admit(
        {
          kind: "project-message",
          commandId: uid(),
          projectId: pid,
          ticketId: null,
          conversationId: conv,
          createdBy: author,
          text: "Read this Project's issue",
        },
        { mode: "plan", conversationVersion: 1, modelId: "owned-no-inference" },
      );
      const asgns = await lib.assignments(admitted.turn.id);
      expect(asgns).toHaveLength(1);
      expect(asgns[0]).toMatchObject({ required: true, tools: asgn.tools });
      expect(await call()).toEqual({ content: "Owned issue 42", isError: false });
      expect(calls).toBe(1);
      expect(
        (
          await db.client<
            Array<{ count: number }>
          >`SELECT count(*)::float8 AS count FROM kabiro.audit_event WHERE kind='mcp.policy_approval' AND scope_type='connection' AND scope_id=${libId}`
        )[0]?.count,
      ).toBe(1);
      await expect(call("delete_issue")).rejects.toThrow("not admitted");
      expect(calls).toBe(1);
      expect(JSON.stringify(await lib.view(author, pid))).not.toContain("owned-secret-token");
      expect(
        (await lib.view(author, foreign)).entries.find((e) => e.id === libId)?.connection,
      ).toBeNull();

      const beforeChange = await conn(libId);
      await conns.connect(libId, mgr, {
        commandId: uid(),
        revisionId: revId,
        expectedVersion: beforeChange.version,
        token: "owned-new-account-key",
      });
      const newAcct = await conn(libId);
      await lib.review(libId, mgr, newAcct.version, [{ name: read.name, digest: read.digest }]);
      expect(
        (await lib.view(mgr, pid)).entries.find((e) => e.id === libId)?.connection?.projectGrants,
      ).toEqual([]);
      await expect(call()).rejects.toThrow("not been granted");
      await expect(lib.grant(libId, pid, mgr, true, beforeChange.version)).rejects.toThrow(
        "current connection",
      );
      await lib.grant(libId, pid, mgr, true, newAcct.version + 1);
      await expect(call()).rejects.toThrow("changed or revoked");
      asgn = {
        ...asgn,
        credentialEpoch: newAcct.credentialEpoch,
        policyVersion: newAcct.version + 1,
      };
      changed = true;
      await expect(call()).rejects.toThrow("tool changed");
      expect(calls).toBe(1);
      changed = false;
      await lib.grant(libId, pid, mgr, false, newAcct.version + 1);
      await expect(call()).rejects.toThrow("not been granted");

      const beforeRec = await conn(libId);
      await conns.connect(libId, mgr, {
        commandId: uid(),
        revisionId: revId,
        expectedVersion: beforeRec.version,
        token: "owned-reconnected-key",
      });
      const rec = await conn(libId);
      await lib.review(libId, mgr, rec.version, [{ name: read.name, digest: read.digest }]);
      await lib.grant(libId, pid, mgr, true, rec.version + 1);
      await expect(call()).rejects.toThrow("changed or revoked");
      await lib.disconnect(libId, mgr);
      await expect(call()).rejects.toThrow("Reconnect");
      expect(calls).toBe(1);
    } finally {
      await handler.close();
    }
  });
});

test("completed private Project turns do not expose personal MCP definitions and shared Ticket work retains exact revisions", async () => {
  await withMcpDb(async (db) => {
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Owned revision fixture", version: "1.0.0" });
      server.registerTool(
        "read_issue",
        { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
        async () => {
          throw new Error("Revision inspection must not invoke an MCP tool");
        },
      );
      return server;
    });
    const conns = createMCPConnections(
      db,
      {
        configured: false,
        read: async () => undefined,
        create: async () => {
          throw new Error("This public fixture does not use credentials");
        },
      },
      "owned-revision-signing-key",
      "https://kabiro.example",
      async (url, init) => handler.fetch(new Request(url, init)),
    );
    const lib = conns.library;
    const turns = createAgentTurnStore(db);
    try {
      const mgr = await addUser(db, "Owned MCP revision account");
      const author = await addUser(db, "Owned MCP revision account");
      const reader = await addUser(db, "Owned MCP revision account");
      const pid = await addProject(db, "mcp", mgr);
      for (const id of [mgr, author, reader])
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${id},'product-contributor',${id === mgr},${mgr})`;

      const addSource = async (scope: "personal" | "project", userId: string) => {
        const def = {
          libraryId: uid(),
          revisionId: uid(),
          expectedRevision: 0,
          scope,
          ...(scope === "project" ? { projectId: pid } : {}),
          content: {
            name: `Owned ${scope} revision`,
            description: `Owned ${scope} definition`,
            endpoint: `https://${scope}.example/mcp`,
            authentication: "none",
            provider: "custom",
            roles: ["planning"],
          },
        };
        await lib.save(def, userId);
        await conns.connect(def.libraryId, userId, {
          commandId: uid(),
          revisionId: def.revisionId,
          expectedVersion: 0,
        });
        const c = await db.client.begin((sql) => lib.connectionIn(sql, def.libraryId));
        const tool = must(c.tools[0]);
        await lib.review(def.libraryId, userId, c.version, [
          { name: tool.name, digest: tool.digest },
        ]);
        await lib.choose(
          {
            libraryId: def.libraryId,
            revisionId: def.revisionId,
            projectId: pid,
            scope,
            role: "planning",
            state: "enable",
            expectedVersion: 0,
          },
          userId,
        );
        return def;
      };
      const doneTurn = async (convId: string, ticketId: string | null) => {
        const { turn } = await turns.admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: pid,
            ticketId,
            conversationId: convId,
            createdBy: author,
            text: "Inspect this owned source without inference",
          },
          { mode: "plan", conversationVersion: 1, modelId: "owned-no-inference" },
        );
        const owner = await turns.claimPending(turn.id);
        if (!owner?.ownerToken) throw new Error("Owned revision turn lease missing");
        expect(await turns.beginDispatch(turn.id, owner.ownerToken)).not.toBeNull();
        expect(
          await turns.settle(turn.id, owner.ownerToken, "completed", "Owned no-inference turn"),
        ).toBe(true);
        return turn.id;
      };

      const personal = await addSource("personal", author);
      const privConv = uid();
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${privConv},${pid},${author})`;
      const privTurn = await doneTurn(privConv, null);
      expect([...(await lib.assignments(privTurn))]).toMatchObject([
        { connectionId: personal.libraryId, revisionId: personal.revisionId },
      ]);
      expect([
        ...(await db.client`SELECT ticket_id,state FROM kabiro.agent_turn WHERE id=${privTurn}`),
      ]).toMatchObject([{ ticket_id: null, state: "completed" }]);
      for (const u of [reader, mgr]) {
        const v = await lib.view(u, pid);
        expect(v.entries.find((e) => e.id === personal.libraryId)).toBeUndefined();
        expect(JSON.stringify(v)).not.toContain(personal.revisionId);
        expect(JSON.stringify(v)).not.toContain(personal.content.endpoint);
      }
      expect(
        (await lib.view(author, pid)).entries
          .find((e) => e.id === personal.libraryId)
          ?.revisions.find((r) => r.id === personal.revisionId),
      ).toMatchObject({ content: personal.content });

      await lib.choose(
        {
          libraryId: personal.libraryId,
          revisionId: personal.revisionId,
          projectId: pid,
          scope: "personal",
          role: "planning",
          state: "disable",
          expectedVersion: 1,
        },
        author,
      );
      const shared = await addSource("project", mgr);
      const tid = uid(),
        sharedConv = uid();
      await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${tid},${pid},'Owned shared source inspection',${author})`;
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${sharedConv},${pid},${tid},${author})`;
      const sharedTurn = await doneTurn(sharedConv, tid);
      expect([
        ...(await db.client`SELECT ticket_id,state FROM kabiro.agent_turn WHERE id=${sharedTurn}`),
      ]).toMatchObject([{ ticket_id: tid, state: "completed" }]);
      expect([...(await lib.assignments(sharedTurn))]).toMatchObject([
        { connectionId: shared.libraryId, revisionId: shared.revisionId },
      ]);
      const newerRev = uid();
      await lib.save(
        {
          ...shared,
          revisionId: newerRev,
          expectedRevision: 1,
          content: { ...shared.content, endpoint: "https://newer.example/mcp" },
        },
        mgr,
      );
      const view = await lib.view(reader, pid);
      const insp = must(view.entries.find((e) => e.id === shared.libraryId));
      expect(insp.editable).toBe(false);
      expect(insp.revisions.map((r) => r.id)).toEqual([newerRev, shared.revisionId]);
      expect(insp.revisions.find((r) => r.id === shared.revisionId)).toMatchObject({
        content: shared.content,
      });
      expect(insp.connection).toMatchObject({ revisionId: shared.revisionId, editable: false });
      expect(insp.connection).not.toHaveProperty("credentialEpoch");
      expect(insp.connection).not.toHaveProperty("secretKey");
      expect(view.entries.find((e) => e.id === personal.libraryId)).toBeUndefined();
      expect(JSON.stringify(view)).not.toContain(personal.revisionId);
    } finally {
      await handler.close();
    }
  });
});
