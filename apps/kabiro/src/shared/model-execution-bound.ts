export class ModelExecutionBoundError extends Error {
  constructor(bound: "input" | "requests") {
    super(`Model ${bound} bound reached. No additional provider request was started.`);
    this.name = "ModelExecutionBoundError";
  }
}

export function modelExecutionBound(cause: unknown): "input" | "requests" | undefined {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    if (record["name"] === "ModelExecutionBoundError" && typeof record["message"] === "string") {
      if (record["message"].startsWith("Model input bound reached.")) return "input";
      if (record["message"].startsWith("Model requests bound reached.")) return "requests";
    }
    current = record["cause"];
  }
  return undefined;
}
