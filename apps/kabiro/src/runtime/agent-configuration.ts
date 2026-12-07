import { and, asc, eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, modelConnectionVersion } from "#db/schema";
import { runtimeBuildBrowserToken, runtimeModelToken } from "#domain/runtime/identity";
import { modelEnvironment } from "../models/api";
import { substrateKabiroURL } from "#domain/runtime/endpoints";

type Database = ReturnType<typeof createDatabase>;
const agentModelID = process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model";
export async function agentConfiguration(
  database: Database,
  changeID: string | null,
  secret: string,
  attemptID: string,
  generation: number,
  browserToolsImage: string | null,
  binding: unknown,
) {
  const validBrowserImage =
    browserToolsImage && /^[a-zA-Z0-9.:/-]+@sha256:[a-f0-9]{64}$/.test(browserToolsImage)
      ? browserToolsImage
      : null;
  if (changeID && !validBrowserImage)
    throw new Error(
      "Configure KABIRO_BROWSER_TOOLS_IMAGE with the pinned Build browser image before starting implementation",
    );
  const [admitted] = changeID
    ? await database.db
        .select({
          modelID: sql<string | null>`${agentTurn.authority}->>'modelId'`,
          provider: modelConnectionVersion.provider,
          reasoningEffort: sql<
            "medium" | "high" | "xhigh" | "max" | null
          >`${agentTurn.authority}->>'codingReasoning'`,
        })
        .from(agentTurn)
        .leftJoin(
          modelConnectionVersion,
          and(
            sql`${modelConnectionVersion.connectionId}::text=${agentTurn.authority}->'modelConnection'->>'connectionID'`,
            sql`${modelConnectionVersion.version}::text=${agentTurn.authority}->'modelConnection'->>'version'`,
          ),
        )
        .where(eq(agentTurn.changeId, changeID))
        .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
        .limit(1)
    : [];
  const modelID = admitted?.modelID ?? agentModelID;
  return {
    modelBaseURL: substrateKabiroURL(`/internal/model/${attemptID}/v1`, binding),
    modelToken: runtimeModelToken(secret, attemptID, generation),
    modelID,
    modelIDs: admitted ? [modelID] : modelEnvironment().models,
    provider: admitted?.provider ?? "openai",
    ...(admitted?.reasoningEffort ? { reasoningEffort: admitted.reasoningEffort } : {}),
    ...(validBrowserImage ? { browserToolsImage: validBrowserImage } : { browserToolsImage: "" }),
    browserURL: substrateKabiroURL(`/internal/build-browser/${attemptID}`, binding),
    browserToken: runtimeBuildBrowserToken(secret, attemptID, generation),
  };
}
