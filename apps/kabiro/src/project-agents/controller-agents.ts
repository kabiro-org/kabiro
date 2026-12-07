import { and, eq } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { projectAgent } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOCS,
  type ProjectAgentCreate,
  type ProjectAgentKnowledgeUpload,
  type ProjectAgentUpdate,
  type ProjectAgentView,
  projectAgentCreateInput,
  projectAgentKnowledgeUploadInput,
  projectAgentUpdateInput,
  slugifyAgentName,
} from "#domain/project/agents";
import { CommandError } from "../command-error";
import {
  type AgentRow,
  normalizeKnowledgeMediaType,
  type ProjectAgentsContext,
  SUPPORTED_KNOWLEDGE_MEDIA_TYPES,
  toAgentView,
} from "./controller-views";

function computeNextRevisions(
  existing: AgentRow,
  input: ReturnType<typeof projectAgentUpdateInput.parse>,
) {
  const existingRevisions = existing.revisions ?? [];
  const nextInstructions =
    input.instructions !== undefined ? input.instructions : existing.instructions;
  const nextModelId = input.modelId !== undefined ? input.modelId : existing.modelId;
  const promptChanged =
    nextInstructions !== existing.instructions || nextModelId !== existing.modelId;
  const shouldRecordRevision =
    input.recordRevision === true || (input.recordRevision !== false && promptChanged);
  const latestRev = existingRevisions.at(-1);
  const differsFromLatest =
    !latestRev || latestRev.instructions !== nextInstructions || latestRev.modelId !== nextModelId;

  if (!shouldRecordRevision || !differsFromLatest) return existingRevisions;

  const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
  return [
    ...existingRevisions,
    {
      version: nextVersion,
      savedAt: new Date().toISOString(),
      instructions: nextInstructions,
      modelId: nextModelId,
    },
  ].slice(-20);
}

async function extractKnowledgeText(
  bytes: Uint8Array,
  mediaType: string,
  convertDocument: ProjectAgentsContext["convertDocument"],
): Promise<string> {
  if (mediaType === "application/json" || mediaType.startsWith("text/")) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    } catch {
      throw new CommandError("conflict", "Text file must contain valid UTF-8.");
    }
  }
  if (convertDocument) {
    const converted = await convertDocument(bytes, mediaType);
    return converted.text.trim();
  }
  throw new CommandError("conflict", "Document converter is unavailable for this file type.");
}

async function createAgentImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  raw: ProjectAgentCreate,
): Promise<ProjectAgentView> {
  await ctx.requireMember(userID, projectID);
  const input = projectAgentCreateInput.parse(raw);

  return ctx.database.client.begin(async (sql) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`project-agent-create:${projectID}`}, 0))`;
    const db = drizzleTransaction(sql);
    const existingRows = await db
      .select({ slug: projectAgent.slug })
      .from(projectAgent)
      .where(eq(projectAgent.projectId, projectID));
    const existingSlugs = new Set(existingRows.map((r) => r.slug));
    const baseSlug = slugifyAgentName(input.slug || input.name);
    let slug = baseSlug;
    let suffix = 2;
    while (existingSlugs.has(slug)) {
      slug = `${baseSlug.slice(0, 52)}-${suffix}`;
      suffix += 1;
    }

    const now = new Date();
    const [created] = await db
      .insert(projectAgent)
      .values({
        id: crypto.randomUUID(),
        projectId: projectID,
        slug,
        name: input.name,
        description: input.description,
        instructions: input.instructions,
        modelId: input.modelId ?? null,
        temperature: input.temperature ?? null,
        memoryEnabled: input.memoryEnabled,
        mcpConnectionIds: input.mcpConnectionIds,
        subAgentIds: input.subAgentIds,
        skills: input.skills,
        knowledgeDocs: [],
        capabilities: normalizeProjectAgentCapabilities(input.capabilities),
        revisions: [
          {
            version: 1,
            savedAt: now.toISOString(),
            instructions: input.instructions,
            modelId: input.modelId ?? null,
          },
        ],
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new CommandError("conflict", "Failed to create agent.");
    return toAgentView(created);
  });
}

async function updateAgentImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  raw: ProjectAgentUpdate,
): Promise<ProjectAgentView> {
  await ctx.requireMember(userID, projectID);
  const input = projectAgentUpdateInput.parse(raw);

  return ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [existing] = await db
      .select()
      .from(projectAgent)
      .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
      .for("update");
    if (!existing) throw new CommandError("not-found", "Agent not found.");

    const nextRevisions = computeNextRevisions(existing, input);
    const [updated] = await db
      .update(projectAgent)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.memoryEnabled !== undefined ? { memoryEnabled: input.memoryEnabled } : {}),
        ...(input.mcpConnectionIds !== undefined
          ? { mcpConnectionIds: input.mcpConnectionIds }
          : {}),
        ...(input.subAgentIds !== undefined ? { subAgentIds: input.subAgentIds } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.capabilities !== undefined
          ? { capabilities: normalizeProjectAgentCapabilities(input.capabilities) }
          : {}),
        revisions: nextRevisions,
        updatedAt: new Date(),
      })
      .where(eq(projectAgent.id, existing.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to update agent.");
    return toAgentView(updated);
  });
}

async function deleteAgentImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
) {
  await ctx.requireMember(userID, projectID);
  await ctx.database.db
    .delete(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  return { ok: true as const };
}

async function uploadKnowledgeImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  raw: ProjectAgentKnowledgeUpload,
): Promise<ProjectAgentView> {
  await ctx.requireMember(userID, projectID);
  const input = projectAgentKnowledgeUploadInput.parse(raw);
  const mediaType = normalizeKnowledgeMediaType(input.fileName, input.mediaType);
  if (!SUPPORTED_KNOWLEDGE_MEDIA_TYPES.has(mediaType)) {
    throw new CommandError(
      "conflict",
      "Supported knowledge files: Markdown (.md), Text (.txt), PDF (.pdf), Word (.docx), CSV (.csv), JSON (.json).",
    );
  }

  const bytes = new Uint8Array(Buffer.from(input.base64, "base64"));
  if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
    throw new CommandError("conflict", "Knowledge files must be between 1 byte and 10 MB.");
  }

  const extractedText = await extractKnowledgeText(bytes, mediaType, ctx.convertDocument);
  if (!extractedText) {
    throw new CommandError("conflict", "No readable text could be extracted from this file.");
  }

  const trimmedText =
    extractedText.length > PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES
      ? extractedText.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES)
      : extractedText;

  return ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [existing] = await db
      .select()
      .from(projectAgent)
      .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
    if (!existing) throw new CommandError("not-found", "Agent not found.");

    const currentDocs = existing.knowledgeDocs ?? [];
    if (currentDocs.length >= PROJECT_AGENT_MAX_KNOWLEDGE_DOCS) {
      throw new CommandError(
        "conflict",
        `At most ${PROJECT_AGENT_MAX_KNOWLEDGE_DOCS} knowledge files can be attached per agent.`,
      );
    }

    const nextDocs = [
      ...currentDocs,
      {
        id: crypto.randomUUID(),
        name: input.fileName,
        mediaType,
        content: trimmedText,
        bytes: Buffer.byteLength(trimmedText, "utf8"),
        addedAt: new Date().toISOString(),
      },
    ];

    const [updated] = await db
      .update(projectAgent)
      .set({ knowledgeDocs: nextDocs, updatedAt: new Date() })
      .where(eq(projectAgent.id, existing.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to save knowledge document.");
    return toAgentView(updated);
  });
}

async function deleteKnowledgeImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  docID: string,
): Promise<ProjectAgentView> {
  await ctx.requireMember(userID, projectID);
  return ctx.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [existing] = await db
      .select()
      .from(projectAgent)
      .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
    if (!existing) throw new CommandError("not-found", "Agent not found.");
    const nextDocs = (existing.knowledgeDocs ?? []).filter((doc) => doc.id !== docID);
    const [updated] = await db
      .update(projectAgent)
      .set({ knowledgeDocs: nextDocs, updatedAt: new Date() })
      .where(eq(projectAgent.id, existing.id))
      .returning();
    if (!updated) throw new CommandError("conflict", "Failed to remove knowledge document.");
    return toAgentView(updated);
  });
}

export function createAgentOperations(ctx: ProjectAgentsContext) {
  return {
    createAgent: (userID: string, projectID: string, raw: ProjectAgentCreate) =>
      createAgentImpl(ctx, userID, projectID, raw),
    updateAgent: (userID: string, projectID: string, agentID: string, raw: ProjectAgentUpdate) =>
      updateAgentImpl(ctx, userID, projectID, agentID, raw),
    deleteAgent: (userID: string, projectID: string, agentID: string) =>
      deleteAgentImpl(ctx, userID, projectID, agentID),
    uploadKnowledge: (
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentKnowledgeUpload,
    ) => uploadKnowledgeImpl(ctx, userID, projectID, agentID, raw),
    deleteKnowledge: (userID: string, projectID: string, agentID: string, docID: string) =>
      deleteKnowledgeImpl(ctx, userID, projectID, agentID, docID),
  };
}
