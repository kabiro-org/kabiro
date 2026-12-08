import { modelProvider } from "#domain/conversation/model-connection";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "./inference-contracts";

export function installationPlanningConnection(): ResolvedModelConnection {
  const baseURL =
    process.env["KABIRO_PLANNING_MODEL_BASE_URL"]?.trim() ||
    process.env["KABIRO_MODEL_BASE_URL"]?.trim();
  const apiKey =
    process.env["KABIRO_PLANNING_MODEL_API_KEY"]?.trim() ||
    process.env["KABIRO_MODEL_API_KEY"]?.trim();
  if (!apiKey)
    throw new CommandError(
      "unavailable",
      "The Planning model is not configured. Configure a model connection in Settings before continuing.",
    );
  const provider = modelProvider.parse(
    process.env["KABIRO_PLANNING_MODEL_PROVIDER"]?.trim() ||
      process.env["KABIRO_MODEL_PROVIDER"]?.trim() ||
      "openai",
  );
  return { provider, ...(baseURL ? { baseURL: baseURL.replace(/\/$/, "") } : {}), apiKey };
}
