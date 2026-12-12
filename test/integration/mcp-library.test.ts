import { expect, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  decodeMCPTools,
  mcpDigest,
} from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import type { MCPSecret } from "../../apps/kabiro/src/integrations/mcp/secrets";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withMcpDb<T>(run: (db: Db) => Promise<T>) {
  const f = await kabiroProcess();
  const db = f.connect();
  try {
    return await run(db);
  } finally {
    await db.client.end();
    await f.dispose();
  }
}

async function addUser(db: Db, admin = false) {
  const id = uid();
  await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'MCP user',${`${id}@mcp.test`},true)`;
  if (admin)
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
  return id;
}

async function addProject(db: Db, prefix: string, owner: string) {
  const id = uid();
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${id},${`${prefix}-${id}`},'MCP Project','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${owner})`;
  return id;
}

test("MCP saves enforce digests, scoping, HTTPS and concurrent revision fencing", async () => {
  await withMcpDb(async (db) => {
    const lib = createMCPLibrary(db);
    const author = await addUser(db);
    const other = await addUser(db);
    const content = {
      name: "Revision source",
      description: "Read issues",
      endpoint: "https://source.example/mcp",
      provider: "custom",
      authentication: "none",
      roles: ["planning"],
    };
    const input = {
      libraryId: uid(),
      revisionId: uid(),
      expectedRevision: 0,
      scope: "personal",
      content,
    };
    await lib.save(input, author);
    expect((await lib.view(author)).entries).toHaveLength(1);
    expect((await lib.view(other)).entries).toHaveLength(0);
    await expect(lib.save({ ...input, scope: "system" }, author)).rejects.toThrow("Manager");
    await expect(
      lib.save(
        { ...input, revisionId: uid(), content: { ...content, endpoint: "http://unsafe.example" } },
        author,
      ),
    ).rejects.toThrow();

    const parallel = await Promise.allSettled(
      ["First", "Second"].map((name) =>
        lib.save(
          { ...input, revisionId: uid(), expectedRevision: 1, content: { ...content, name } },
          author,
        ),
      ),
    );
    expect(parallel.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(parallel.filter((r) => r.status === "rejected")).toHaveLength(1);
    const entry = must((await lib.view(author)).entries[0]);
    expect(entry.revisions.map((r) => r.revision)).toEqual([2, 1]);
    for (const r of entry.revisions) expect(r.digest).toBe(mcpDigest(r.content));
  });
});

test("MCP connections enforce tool review, project grants, schema-drift blocking, credential CAS and disconnect fencing", async () => {
  await withMcpDb(async (db) => {
    const stored = new Map<string, MCPSecret>();
    let calls = 0;
    let changed = false;
    let onSecretCreate: (() => Promise<void>) | undefined;
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "MCP fixture", version: "1.0.0" });
      server.registerTool(
        "read_issue",
        {
          description: changed ? "Changed schema contract" : "Read an issue",
          inputSchema: z.object({ id: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ id }) => {
          calls++;
          return { content: [{ type: "text", text: `Issue ${id}` }] };
        },
      );
      server.registerTool(
        "delete_issue",
        { description: "Delete an issue", inputSchema: z.object({ id: z.string() }) },
        async () => {
          throw new Error("Write tool must never run");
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
          await onSecretCreate?.();
        },
      },
      "mcp-hmac-key",
      "https://kabiro.example",
      async (url, init) => handler.fetch(new Request(url, init)),
    );
    const lib = conns.library;
    const conn = (id: string) => db.client.begin((sql) => lib.connectionIn(sql, id));
    try {
      const mgr = await addUser(db, true);
      const author = await addUser(db);
      const pid = await addProject(db, "mcp", mgr);
      const foreign = await addProject(db, "mcp", mgr);
      for (const id of [pid, foreign])
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${author},'product-contributor',false,${mgr})`;

      const libId = uid();
      const revId = uid();
      await lib.save(
        {
          libraryId: libId,
          revisionId: revId,
          expectedRevision: 0,
          scope: "system",
          content: {
            name: "Shared source",
            description: "Read our issues",
            endpoint: "https://mcp.example/mcp",
            authentication: "bearer",
            provider: "custom",
            roles: ["planning", "build"],
          },
        },
        mgr,
      );

      // Connect directly to ready with all discovered tools enabled, optionally narrow tools, grant project, and admit on turn.
      expect(
        await conns.connect(libId, mgr, {
          commandId: uid(),
          revisionId: revId,
          expectedVersion: 0,
          token: "secret-bearer-token",
        }),
      ).toEqual({ authorizationUrl: null });
      const full = await conn(libId);
      expect(full.state).toBe("ready");
      expect(full.allowedTools.map((t) => t.name).sort()).toEqual(["delete_issue", "read_issue"]);
      const read = must((await decodeMCPTools(full.tools)).find((t) => t.name === "read_issue"));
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
      const invoke = (name = "read_issue") =>
        conns.call(
          asgn,
          pid,
          author,
          name,
          { id: "42" },
          async () => {},
          new AbortController().signal,
        );

      await expect(invoke()).rejects.toThrow("not been granted");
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
      const admitted = await createAgentTurnStore(db).admit(
        {
          kind: "project-message",
          commandId: uid(),
          projectId: pid,
          ticketId: null,
          conversationId: conv,
          createdBy: author,
          text: "Read issue 42",
        },
        { mode: "plan", conversationVersion: 1, modelId: "no-inference" },
      );
      expect(await lib.assignments(admitted.turn.id)).toMatchObject([
        { required: true, tools: asgn.tools },
      ]);
      expect(await invoke()).toEqual({ content: "Issue 42", isError: false });
      await expect(invoke("delete_issue")).rejects.toThrow("not admitted");
      expect(calls).toBe(1);
      expect(JSON.stringify(await lib.view(author, pid))).not.toContain("secret-bearer-token");
      expect(
        (await lib.view(author, foreign)).entries.find((e) => e.id === libId)?.connection,
      ).toBeNull();

      // Reconnecting clears grants and invalidates old epoch; minor description changes stay working; disconnect revokes.
      const beforeReconnect = await conn(libId);
      await conns.connect(libId, mgr, {
        commandId: uid(),
        revisionId: revId,
        expectedVersion: beforeReconnect.version,
        token: "new-bearer-token",
      });
      const reconnected = await conn(libId);
      await lib.review(libId, mgr, reconnected.version, [{ name: read.name, digest: read.digest }]);
      await lib.grant(libId, pid, mgr, true, reconnected.version + 1);
      await expect(invoke()).rejects.toThrow("changed or revoked");
      asgn = {
        ...asgn,
        credentialEpoch: reconnected.credentialEpoch,
        policyVersion: reconnected.version + 1,
      };
      changed = true;
      expect(await invoke()).toEqual({ content: "Issue 42", isError: false });
      changed = false;
      await lib.disconnect(libId, mgr);
      await expect(invoke()).rejects.toThrow("Reconnect");

      // Credential write CAS rejects stale writes if epoch changes mid-connect.
      const casLib = uid();
      const casRev = uid();
      await lib.save(
        {
          libraryId: casLib,
          revisionId: casRev,
          expectedRevision: 0,
          scope: "personal",
          content: {
            name: "CAS source",
            description: "Reject stale write",
            endpoint: "https://mcp.example/mcp",
            authentication: "bearer",
            provider: "custom",
            roles: ["planning"],
          },
        },
        author,
      );
      onSecretCreate = async () => {
        await db.client`UPDATE kabiro.library_item SET credential_epoch=${uid()} WHERE kind='mcp' AND id=${casLib}`;
      };
      await expect(
        conns.connect(casLib, author, {
          commandId: uid(),
          revisionId: casRev,
          expectedVersion: 0,
          token: "stale-token",
        }),
      ).rejects.toThrow("Could not connect");
      const [casRow] = await db.client<
        Array<{ secret_key: string | null }>
      >`SELECT secret_key FROM kabiro.library_item WHERE kind='mcp' AND id=${casLib}`;
      expect(casRow?.secret_key).toBeNull();
    } finally {
      await handler.close();
    }
  });
});

test("private MCP definitions stay hidden from other Project members while shared revisions remain visible", async () => {
  await withMcpDb(async (db) => {
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Scope fixture", version: "1.0.0" });
      server.registerTool(
        "read_issue",
        { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
      );
      return server;
    });
    const conns = createMCPConnections(
      db,
      { configured: false, read: async () => undefined, create: async () => {} },
      "scope-hmac-key",
      "https://kabiro.example",
      async (url, init) => handler.fetch(new Request(url, init)),
    );
    const lib = conns.library;
    try {
      const mgr = await addUser(db);
      const author = await addUser(db);
      const reader = await addUser(db);
      const pid = await addProject(db, "scope", mgr);
      for (const id of [mgr, author, reader])
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${id},'product-contributor',${id === mgr},${mgr})`;

      const personalId = uid();
      const personalRev = uid();
      await lib.save(
        {
          libraryId: personalId,
          revisionId: personalRev,
          expectedRevision: 0,
          scope: "personal",
          content: {
            name: "Personal MCP",
            description: "Private",
            endpoint: "https://personal.example/mcp",
            authentication: "none",
            provider: "custom",
            roles: ["planning"],
          },
        },
        author,
      );
      const sharedId = uid();
      const sharedRev = uid();
      await lib.save(
        {
          libraryId: sharedId,
          revisionId: sharedRev,
          expectedRevision: 0,
          scope: "project",
          projectId: pid,
          content: {
            name: "Project MCP",
            description: "Shared",
            endpoint: "https://project.example/mcp",
            authentication: "none",
            provider: "custom",
            roles: ["planning"],
          },
        },
        mgr,
      );
      await conns.connect(sharedId, mgr, {
        commandId: uid(),
        revisionId: sharedRev,
        expectedVersion: 0,
      });
      const readerView = await lib.view(reader, pid);
      expect(readerView.entries.find((e) => e.id === personalId)).toBeUndefined();
      expect(JSON.stringify(readerView)).not.toContain(personalRev);
      const sharedEntry = must(readerView.entries.find((e) => e.id === sharedId));
      expect(sharedEntry.editable).toBe(false);
      expect(sharedEntry.connection).toMatchObject({ revisionId: sharedRev, editable: false });
      expect(sharedEntry.connection).not.toHaveProperty("credentialEpoch");
      expect(sharedEntry.connection).not.toHaveProperty("secretKey");
    } finally {
      await handler.close();
    }
  });
});
