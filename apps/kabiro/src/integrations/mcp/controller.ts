import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { libraryChoice, libraryItem } from "#db/schema";
import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  isPublicMCPHost,
  type LibraryCapabilities,
  type MCPDefinition,
  type MCPLibraryView,
  mcpChoiceInput,
  mcpCover,
  mcpDefinitionInput,
  mcpSaveInput,
  type SkillRole,
} from "#domain/skills-and-mcp";
import { starterSkills } from "../../agents/skills/starters";
import { libraryCapabilitiesIn } from "../../platform/access/authority";
import { createTypedOpenBaoStore, type TypedOpenBaoStore } from "../../platform/secrets/openbao";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";

export const MCP_LIMITS = {
  servers: 8,
  toolsPerServer: 32,
  toolsPerTurn: 64,
  description: 1024,
  schemaBytes: 16 * 1024,
  concurrency: 3,
} as const;
type RemoteTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
export function boundedMCPTools(tools: readonly RemoteTool[], server: string): RemoteTool[] {
  if (tools.length > MCP_LIMITS.toolsPerServer)
    reportFailure("MCP tool catalog truncated", { server })(
      new Error("At most 32 tools are exposed per server"),
    );
  return tools.slice(0, MCP_LIMITS.toolsPerServer).flatMap((tool) => {
    if (Buffer.byteLength(JSON.stringify(tool.inputSchema)) > MCP_LIMITS.schemaBytes) {
      reportFailure("MCP tool schema skipped", { server })(
        new Error("Tool JSON schema exceeds 16 KiB"),
      );
      return [];
    }
    return [
      { ...tool, description: (tool.description ?? tool.name).slice(0, MCP_LIMITS.description) },
    ];
  });
}

type StoredMCP = MCPDefinition & { secretKey?: string };
const MCP_COLUMNS = {
  id: libraryItem.id,
  kind: libraryItem.kind,
  scope: libraryItem.scope,
  ownerId: libraryItem.ownerId,
  projectId: libraryItem.projectId,
  latestRevision: libraryItem.latestRevision,
  currentContent: libraryItem.currentContent,
};
async function persistMCP(
  db: DbExecutor,
  input: z.infer<typeof mcpSaveInput>,
  existing: typeof libraryItem.$inferSelect | undefined,
  userId: string,
  projectId: string | null,
  currentContent: StoredMCP,
) {
  if (existing) {
    const [updated] = await db
      .update(libraryItem)
      .set({ currentContent, latestRevision: sql`${libraryItem.latestRevision} + 1` })
      .where(
        and(
          eq(libraryItem.id, input.libraryId),
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.latestRevision, existing.latestRevision),
        ),
      )
      .returning({ id: libraryItem.id });
    if (!updated) throw new CommandError("conflict", "Connection changed. Reload before saving.");
  } else {
    await db.insert(libraryItem).values({
      id: input.libraryId,
      kind: "mcp",
      scope: input.scope,
      ownerId: input.scope === "personal" ? userId : null,
      projectId,
      latestRevision: 1,
      currentContent,
    });
  }
}
function assertEditable(
  existing: typeof libraryItem.$inferSelect | undefined,
  input: z.infer<typeof mcpSaveInput>,
  userId: string,
  access: LibraryCapabilities,
  projectId: string | null,
) {
  if (
    existing &&
    (existing.kind !== "mcp" ||
      existing.scope !== input.scope ||
      existing.projectId !== projectId ||
      !canEditLibraryEntry(existing, userId, access))
  )
    throw new CommandError("not-found", "Connection not found");
}
function choiceBoundary(input: z.infer<typeof mcpChoiceInput>, userId: string) {
  const projectId = input.scope === "system" ? null : (input.projectId as string);
  const userID = input.scope === "personal" ? userId : null;
  return {
    projectId,
    userID,
    condition: and(
      eq(libraryChoice.itemId, input.libraryId),
      eq(libraryChoice.scope, input.scope),
      eq(libraryChoice.role, input.role),
      projectId ? eq(libraryChoice.projectId, projectId) : isNull(libraryChoice.projectId),
      userID ? eq(libraryChoice.userId, userID) : isNull(libraryChoice.userId),
    ),
  };
}
export type ResolvedMCP = { id: string; content: MCPDefinition; headers: Record<string, string> };
function enabledMCPEntries(view: MCPLibraryView, role: SkillRole, personal = true) {
  return view.entries.filter(
    (entry) =>
      (personal || entry.scope !== "personal") &&
      entry.current.content.roles.includes(role) &&
      resolveScopedChoice(view.choices, entry.id, role, personal)?.state === "enable",
  );
}

async function publicEndpoint(endpoint: string) {
  const url = new URL(mcpDefinitionInput.shape.endpoint.parse(endpoint));
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicMCPHost(address)))
    throw new CommandError(
      "conflict",
      "Use a public HTTPS MCP endpoint, not a private network address.",
    );
  return { url, address: addresses[0] as { address: string; family: number } };
}
const validateMCPEndpoint = async (endpoint: string) => (await publicEndpoint(endpoint)).url;
const MAX_MCP_RESPONSE_BYTES = 8 * 1024 * 1024;

function limitReadableStream(
  source: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes: number,
  onExceeded: () => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  let seen = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          onExceeded();
          controller.error(
            new CommandError("unavailable", "MCP endpoint response exceeded the 8 MiB size limit."),
          );
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** Every transport request is checked; redirects cannot carry credentials elsewhere. */
export const mcpFetch = async (request: string | URL | Request, init?: RequestInit) => {
  const incoming = new Request(request, init);
  const { url, address } = await publicEndpoint(incoming.url);
  const body =
    incoming.method === "GET" || incoming.method === "HEAD"
      ? undefined
      : Buffer.from(await incoming.arrayBuffer());
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: incoming.method,
        headers: Object.fromEntries(incoming.headers),
        signal: AbortSignal.any([incoming.signal, AbortSignal.timeout(30_000)]),
        lookup: (_host, options, done) =>
          options.all ? done(null, [address]) : done(null, address.address, address.family),
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(
            new CommandError(
              "unavailable",
              "MCP endpoint redirects are not allowed. Use the final HTTPS endpoint.",
            ),
          );
          return;
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        const empty = incoming.method === "HEAD" || status === 204 || status === 304;
        const contentLength = Number(headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > MAX_MCP_RESPONSE_BYTES) {
          res.destroy();
          reject(
            new CommandError("unavailable", "MCP endpoint response exceeded the 8 MiB size limit."),
          );
          return;
        }
        resolve(
          new Response(
            empty
              ? null
              : limitReadableStream(
                  Readable.toWeb(res) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>,
                  MAX_MCP_RESPONSE_BYTES,
                  () => res.destroy(),
                ),
            {
              status,
              headers,
            },
          ),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};

export async function connectRemoteMCP(entry: ResolvedMCP, signal?: AbortSignal, timeout = 8000) {
  const bounded = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    : AbortSignal.timeout(timeout);
  const endpoint = await validateMCPEndpoint(entry.content.endpoint);
  for (const legacy of [false, true]) {
    bounded.throwIfAborted();
    const client = new Client({ name: "kabiro", version: "1.0.0" });
    let initialized = false;
    const options = {
      requestInit: { headers: entry.headers },
      fetch: (request: string | URL | Request, init?: RequestInit) => {
        const startup = new AbortController();
        const onStartupTimeout = () => startup.abort(bounded.reason);
        if (!initialized) {
          bounded.throwIfAborted();
          bounded.addEventListener("abort", onStartupTimeout, { once: true });
        }
        const signals = [
          startup.signal,
          ...(signal ? [signal] : []),
          ...(init?.signal ? [init.signal] : []),
        ];
        return mcpFetch(request, { ...init, signal: AbortSignal.any(signals) }).finally(() =>
          bounded.removeEventListener("abort", onStartupTimeout),
        );
      },
    };
    const transport = legacy
      ? new SSEClientTransport(endpoint, options)
      : new StreamableHTTPClientTransport(endpoint, options);
    try {
      await client.connect(transport, { signal: bounded, timeout });
      const { tools } = await client.listTools(undefined, { signal: bounded, timeout });
      initialized = true;
      return { client, tools: boundedMCPTools(tools, entry.content.key) };
    } catch {
      await client.close().catch(() => {});
      if (legacy)
        throw new CommandError(
          "unavailable",
          "Could not connect. Check the endpoint and authentication settings.",
        );
    }
  }
  throw new CommandError("unavailable", "The MCP connection is unavailable.");
}

export function createMCPController(
  database: ReturnType<typeof createDatabase>,
  secrets: Pick<
    TypedOpenBaoStore<{ secret: string }>,
    "read" | "create" | "delete"
  > = createTypedOpenBaoStore<{ secret: string }>(),
) {
  const visible = (userId: string, projectId?: string) =>
    and(
      eq(libraryItem.kind, "mcp"),
      or(
        eq(libraryItem.scope, "system"),
        eq(libraryItem.ownerId, userId),
        projectId ? eq(libraryItem.projectId, projectId) : undefined,
      ),
    );
  async function listIn(
    db: DbExecutor,
    userId: string,
    projectId?: string,
  ): Promise<MCPLibraryView> {
    const access = await libraryCapabilitiesIn(db, userId, projectId);
    const rows = await db
      .select(MCP_COLUMNS)
      .from(libraryItem)
      .where(visible(userId, projectId))
      .orderBy(asc(libraryItem.scope), asc(libraryItem.id));
    const choices = rows.length
      ? await db
          .select({
            libraryId: libraryChoice.itemId,
            scope: libraryChoice.scope,
            role: libraryChoice.role,
            state: libraryChoice.state,
          })
          .from(libraryChoice)
          .where(
            and(
              inArray(
                libraryChoice.itemId,
                rows.map((r) => r.id),
              ),
              or(
                eq(libraryChoice.scope, "system"),
                projectId
                  ? and(eq(libraryChoice.scope, "project"), eq(libraryChoice.projectId, projectId))
                  : undefined,
                and(
                  eq(libraryChoice.scope, "personal"),
                  eq(libraryChoice.userId, userId),
                  projectId
                    ? eq(libraryChoice.projectId, projectId)
                    : isNull(libraryChoice.projectId),
                ),
              ),
            ),
          )
      : [];
    return {
      ...access,
      choices,
      entries: rows.flatMap((r) => {
        if (!r.currentContent) return [];
        const { secretKey, ...raw } = r.currentContent as StoredMCP;
        const content = mcpDefinitionInput.parse(raw);
        return [
          {
            id: r.id,
            scope: r.scope,
            ownerId: r.ownerId,
            projectId: r.projectId,
            editable: canEditLibraryEntry(r, userId, access),
            current: { id: r.id, revision: r.latestRevision, content },
            hasSecret: Boolean(secretKey),
            cover: mcpCover(r.id, content.provider),
          },
        ];
      }),
    };
  }
  async function entryIn(db: DbExecutor, userId: string, libraryId: string, projectId?: string) {
    await libraryCapabilitiesIn(db, userId, projectId);
    const [row] = await db
      .select(MCP_COLUMNS)
      .from(libraryItem)
      .where(and(visible(userId, projectId), eq(libraryItem.id, libraryId)));
    if (!row?.currentContent) throw new CommandError("not-found", "Connection not found");
    return row;
  }
  async function resolveEntry(row: typeof libraryItem.$inferSelect): Promise<ResolvedMCP> {
    const { secretKey, ...raw } = row.currentContent as StoredMCP;
    const content = mcpDefinitionInput.parse(raw);
    const secret =
      content.authType !== "none" && secretKey
        ? (await secrets.read(secretKey))?.secret
        : undefined;
    if (content.authType !== "none" && !secret)
      throw new CommandError("unavailable", "This connection needs an authentication secret.");
    return {
      id: row.id,
      content,
      headers: secret
        ? {
            [content.authType === "bearer" ? "Authorization" : (content.authHeader as string)]:
              content.authType === "bearer" ? `Bearer ${secret}` : secret,
          }
        : {},
    };
  }
  async function resolveAssignment(
    role: SkillRole,
    db: DbExecutor,
    context: { projectID: string; userID: string; personal?: boolean },
  ): Promise<ResolvedMCP[]> {
    const view = await listIn(db, context.userID, context.projectID);
    const ids = enabledMCPEntries(view, role, context.personal !== false).map((entry) => entry.id);
    if (ids.length > MCP_LIMITS.servers)
      reportFailure("MCP server assignments truncated", { role })(
        new Error("At most 8 MCP servers are enabled per role"),
      );
    const admittedIds = ids.slice(0, MCP_LIMITS.servers);
    if (!ids.length) return [];
    const rows = await db
      .select(MCP_COLUMNS)
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "mcp"), inArray(libraryItem.id, admittedIds)));
    const resolved: ResolvedMCP[] = [];
    await runBounded(rows, MCP_LIMITS.concurrency, async (row) => {
      try {
        resolved.push(await resolveEntry(row));
      } catch {
        reportFailure("MCP authentication unavailable")(
          new Error("Connection authentication could not be loaded"),
        );
      }
    });
    resolved.sort((a, b) => a.id.localeCompare(b.id));
    const counts = new Map<string, number>();
    for (const entry of resolved)
      counts.set(entry.content.key, (counts.get(entry.content.key) ?? 0) + 1);
    return resolved.filter((entry) => {
      if (counts.get(entry.content.key) === 1) return true;
      reportFailure("MCP namespace conflict", { server: entry.content.key })(
        new Error(
          "Rename connections with duplicate tool namespaces before enabling them together",
        ),
      );
      return false;
    });
  }
  async function assertChoiceLimit(
    db: DbExecutor,
    userId: string,
    input: z.infer<typeof mcpChoiceInput>,
  ) {
    if (input.state !== "enable") return;
    const view = await listIn(db, userId, input.projectId);
    if (input.scope === "system")
      view.choices = view.choices.filter((choice) => choice.scope === "system");
    if (enabledMCPEntries(view, input.role, input.scope === "personal").length > MCP_LIMITS.servers)
      throw new CommandError(
        "conflict",
        "At most 8 MCP connections can be enabled per work type. Disable another connection first.",
      );
  }
  return {
    list: (userId: string, projectId?: string) => listIn(database.db, userId, projectId),
    resolveAssignment,
    async save(userId: string, raw: z.input<typeof mcpSaveInput>) {
      const input = mcpSaveInput.parse(raw);
      if (starterSkills.some((skill) => skill.id === input.libraryId))
        throw new CommandError(
          "conflict",
          "This library identity belongs to a built-in Skill. Create a new connection.",
        );
      await validateMCPEndpoint(input.content.endpoint);
      let createdSecret: string | undefined;
      let obsoleteSecret: string | undefined;
      let committed = false;
      try {
        const access = await libraryCapabilitiesIn(database.db, userId, input.projectId);
        if (!canManageLibraryScope(access, input.scope, input.projectId))
          throw new CommandError("forbidden", "Manager access required to save this connection.");
        const [existing] = await database.db
          .select(MCP_COLUMNS)
          .from(libraryItem)
          .where(eq(libraryItem.id, input.libraryId));
        assertEditable(
          existing,
          input,
          userId,
          access,
          input.scope === "project" ? (input.projectId as string) : null,
        );
        if (typeof input.secret === "string") {
          createdSecret = `mcp/${input.libraryId}/${crypto.randomUUID()}`;
          await secrets.create(createdSecret, { secret: input.secret });
        }
        const result = await database.db.transaction(async (db) => {
          const access = await libraryCapabilitiesIn(db, userId, input.projectId);
          if (!canManageLibraryScope(access, input.scope, input.projectId))
            throw new CommandError("forbidden", "Manager access required to save this connection.");
          const [existing] = await db
            .select(MCP_COLUMNS)
            .from(libraryItem)
            .where(eq(libraryItem.id, input.libraryId));
          const projectId = input.scope === "project" ? (input.projectId as string) : null;
          assertEditable(existing, input, userId, access, projectId);
          let secretKey = (existing?.currentContent as StoredMCP | undefined)?.secretKey;
          const previousKey = secretKey;
          if (input.secret === null) secretKey = undefined;
          if (typeof input.secret === "string") {
            secretKey = createdSecret;
          }
          const currentContent = { ...input.content, ...(secretKey ? { secretKey } : {}) };
          obsoleteSecret = previousKey !== secretKey ? previousKey : undefined;
          await persistMCP(db, input, existing, userId, projectId, currentContent);
          return { libraryId: input.libraryId };
        });
        committed = true;
        if (obsoleteSecret) await secrets.delete(obsoleteSecret);
        return result;
      } catch (cause) {
        if (createdSecret && !committed) await secrets.delete(createdSecret).catch(() => {});
        throw cause;
      }
    },
    async remove(userId: string, libraryId: string, projectId?: string) {
      const result = await database.db.transaction(async (db) => {
        const entry = await entryIn(db, userId, libraryId, projectId);
        const access = await libraryCapabilitiesIn(db, userId, entry.projectId ?? undefined);
        if (!canEditLibraryEntry(entry, userId, access))
          throw new CommandError("forbidden", "Manager access required to delete this connection.");
        await db
          .delete(libraryItem)
          .where(and(eq(libraryItem.id, libraryId), eq(libraryItem.kind, "mcp")));
        return { secretKey: (entry.currentContent as StoredMCP).secretKey };
      });
      if (result.secretKey) await secrets.delete(result.secretKey);
      return { deleted: true };
    },
    async choose(userId: string, raw: z.input<typeof mcpChoiceInput>) {
      const input = mcpChoiceInput.parse(raw);
      return database.db.transaction(async (db) => {
        const access = await libraryCapabilitiesIn(db, userId, input.projectId);
        if (!canManageLibraryScope(access, input.scope, input.projectId))
          throw new CommandError("forbidden", "Manager access required to change these defaults.");
        if (input.scope !== "system" && !input.projectId)
          throw new CommandError("conflict", "Select a Project before choosing connections.");
        const entry = await entryIn(db, userId, input.libraryId, input.projectId);
        if (
          (input.scope === "system" && entry.scope !== "system") ||
          (input.scope !== "personal" && entry.scope === "personal")
        )
          throw new CommandError("conflict", "Shared defaults require a shared connection.");
        if (!(entry.currentContent as StoredMCP).roles.includes(input.role))
          throw new CommandError("conflict", "Connection is unavailable for this work type.");
        const { projectId, userID, condition } = choiceBoundary(input, userId);
        if (input.state === "inherit") await db.delete(libraryChoice).where(condition);
        else
          await db
            .insert(libraryChoice)
            .values({
              id: crypto.randomUUID(),
              itemId: input.libraryId,
              scope: input.scope,
              projectId,
              userId: userID,
              role: input.role,
              state: input.state,
            })
            .onConflictDoUpdate({
              target: [
                libraryChoice.itemId,
                libraryChoice.scope,
                libraryChoice.projectId,
                libraryChoice.userId,
                libraryChoice.role,
              ],
              set: { state: input.state },
            });
        await assertChoiceLimit(db, userId, input);
        return { saved: true };
      });
    },
    async testConnection(
      userId: string,
      libraryId: string,
      projectId?: string,
      signal?: AbortSignal,
    ) {
      const entry = await entryIn(database.db, userId, libraryId, projectId);
      const remote = await connectRemoteMCP(await resolveEntry(entry), signal, 10000);
      try {
        return { ok: true, toolCount: remote.tools.length, tools: remote.tools.map((t) => t.name) };
      } finally {
        await remote.client.close();
      }
    },
  };
}
