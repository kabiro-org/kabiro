import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { projectRelease, verification } from "#db/schema";

type MCPDb = ReturnType<typeof createDatabase>["db"];

export type MCPSourceTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  zodSchema?: z.ZodType;
  run(args: Record<string, unknown>): Promise<{ content: string; isError: boolean }>;
};

const compiledSchemaCache = new Map<string, z.ZodType>();

export const compileSourceToolSchema = (tool: MCPSourceTool): z.ZodType => {
  if (tool.zodSchema) return tool.zodSchema;
  const key = JSON.stringify(tool.inputSchema);
  let compiled = compiledSchemaCache.get(key);
  if (!compiled) {
    compiled = z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
    if (compiledSchemaCache.size >= 512)
      compiledSchemaCache.delete(compiledSchemaCache.keys().next().value as string);
    compiledSchemaCache.set(key, compiled);
  }
  return compiled;
};

export function defineZodMcpTool<T extends z.ZodType>(
  scope: { authorize(): Promise<void>; signal: AbortSignal },
  spec: {
    name: string;
    description: string;
    schema: T;
    maxChars?: number | undefined;
    execute: (args: z.output<T>) => Promise<unknown>;
  },
): MCPSourceTool {
  let cachedJsonSchema: Record<string, unknown> | undefined;
  return {
    name: spec.name,
    description: spec.description,
    get inputSchema() {
      if (!cachedJsonSchema) {
        const { $schema: _, ...rest } = z.toJSONSchema(spec.schema, { io: "input" }) as Record<
          string,
          unknown
        >;
        cachedJsonSchema = rest;
      }
      return cachedJsonSchema;
    },
    zodSchema: spec.schema,
    async run(args) {
      scope.signal.throwIfAborted();
      await scope.authorize();
      const parsed = spec.schema.safeParse(args ?? {});
      if (!parsed.success)
        return {
          content: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid input",
          isError: true,
        };
      try {
        const out = JSON.stringify(await spec.execute(parsed.data));
        scope.signal.throwIfAborted();
        return {
          content: spec.maxChars === undefined ? out : out.slice(0, spec.maxChars),
          isError: false,
        };
      } catch (cause) {
        if (scope.signal.aborted) throw cause;
        return { content: cause instanceof Error ? cause.message : String(cause), isError: true };
      }
    },
  };
}

export async function readLatestChangeChecks(db: MCPDb, ticketID: string) {
  const [latest] = await db
    .select({
      verificationID: verification.id,
      commitSha: verification.commitSha,
      state: verification.state,
      summary: verification.summary,
      completedAt: verification.completedAt,
      updatedAt: verification.updatedAt,
      reviewID: verification.reviewId,
      reviewState: verification.reviewState,
      reviewResult: verification.reviewResult,
    })
    .from(verification)
    .where(eq(verification.ticketId, ticketID))
    .orderBy(desc(verification.createdAt))
    .limit(1);
  const reviewDone =
    latest?.reviewState === "passed" ||
    latest?.reviewState === "changes-requested" ||
    latest?.reviewState === "incomplete";
  return {
    latestVerification: latest
      ? {
          verificationID: latest.verificationID,
          commitSha: latest.commitSha,
          state: latest.state,
          summary: latest.summary,
          completedAt: latest.completedAt,
        }
      : null,
    latestReview:
      latest?.reviewID && latest.reviewState
        ? {
            reviewID: latest.reviewID,
            commitSha: latest.commitSha,
            state: latest.reviewState,
            result: latest.reviewResult,
            completedAt: reviewDone ? latest.updatedAt : null,
          }
        : null,
  };
}

export async function readProjectReleasesSummary(
  db: MCPDb,
  projectID: string,
  options: { limit?: number; onlyPublished?: boolean } = {},
) {
  const publishedWhere = and(
    eq(projectRelease.projectId, projectID),
    eq(projectRelease.state, "published"),
  );
  const [releases, [last]] = await Promise.all([
    db
      .select({
        version: projectRelease.version,
        commitSha: projectRelease.commitSha,
        state: projectRelease.state,
        publishedAt: projectRelease.publishedAt,
      })
      .from(projectRelease)
      .where(options.onlyPublished ? publishedWhere : eq(projectRelease.projectId, projectID))
      .orderBy(desc(options.onlyPublished ? projectRelease.publishedAt : projectRelease.createdAt))
      .limit(options.limit ?? 10),
    options.onlyPublished
      ? Promise.resolve([undefined])
      : db
          .select({ version: projectRelease.version })
          .from(projectRelease)
          .where(publishedWhere)
          .orderBy(desc(projectRelease.publishedAt), desc(projectRelease.id))
          .limit(1),
  ]);
  return { releases, lastPublishedVersion: last?.version ?? null };
}
