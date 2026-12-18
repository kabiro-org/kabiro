import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { candidateReview, projectRelease, verification } from "#db/schema";
import type { MCPSourceTool } from "./sources";

type MCPDb = ReturnType<typeof createDatabase>["db"];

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
        cachedJsonSchema = z.toJSONSchema(spec.schema, { io: "input" }) as Record<string, unknown>;
        delete cachedJsonSchema["$schema"];
      }
      return cachedJsonSchema;
    },
    zodSchema: spec.schema,
    async run(args) {
      scope.signal.throwIfAborted();
      await scope.authorize();
      const parsed = spec.schema.safeParse(args ?? {});
      if (!parsed.success) {
        return {
          content: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid input",
          isError: true,
        };
      }
      try {
        const serialized = JSON.stringify(await spec.execute(parsed.data));
        scope.signal.throwIfAborted();
        return {
          content: spec.maxChars === undefined ? serialized : serialized.slice(0, spec.maxChars),
          isError: false,
        };
      } catch (cause) {
        if (scope.signal.aborted) throw cause;
        return { content: cause instanceof Error ? cause.message : String(cause), isError: true };
      }
    },
  };
}

export async function readLatestChangeChecks(db: MCPDb, changeID: string) {
  const [[latestVerification], [latestReview]] = await Promise.all([
    db
      .select({
        verificationID: verification.id,
        commitSha: verification.commitSha,
        state: verification.state,
        summary: verification.summary,
        completedAt: verification.completedAt,
      })
      .from(verification)
      .where(eq(verification.changeId, changeID))
      .orderBy(desc(verification.createdAt))
      .limit(1),
    db
      .select({
        reviewID: candidateReview.id,
        commitSha: candidateReview.commitSha,
        state: candidateReview.state,
        result: candidateReview.result,
        completedAt: candidateReview.completedAt,
      })
      .from(candidateReview)
      .where(eq(candidateReview.changeId, changeID))
      .orderBy(desc(candidateReview.createdAt), desc(candidateReview.id))
      .limit(1),
  ]);
  return { latestVerification: latestVerification ?? null, latestReview: latestReview ?? null };
}

export async function readProjectReleasesSummary(
  db: MCPDb,
  projectID: string,
  options: { limit?: number; onlyPublished?: boolean } = {},
) {
  const limit = options.limit ?? 10;
  const where = options.onlyPublished
    ? and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published"))
    : eq(projectRelease.projectId, projectID);
  const [releases, [last]] = await Promise.all([
    db
      .select({
        version: projectRelease.version,
        commitSha: projectRelease.commitSha,
        state: projectRelease.state,
        publishedAt: projectRelease.publishedAt,
      })
      .from(projectRelease)
      .where(where)
      .orderBy(desc(options.onlyPublished ? projectRelease.publishedAt : projectRelease.createdAt))
      .limit(limit),
    options.onlyPublished
      ? Promise.resolve([undefined])
      : db
          .select({ version: projectRelease.version })
          .from(projectRelease)
          .where(
            and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
          )
          .orderBy(desc(projectRelease.publishedAt), desc(projectRelease.id))
          .limit(1),
  ]);
  return { releases, lastPublishedVersion: last?.version ?? null };
}
