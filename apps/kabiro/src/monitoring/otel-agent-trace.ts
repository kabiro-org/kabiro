import type { ProjectAgentRunStepRecord } from "#db/schema";
import {
  extractEventContent,
  firstNumber,
  firstString,
  type ParsedSpan,
  redactOtelText,
} from "./otel-spans";
import { type MonitoringSignal, monitoringDigest } from "./payload";

export type OtelAgentTrace = {
  traceId: string;
  entityName: string;
  kind: "chat" | "workflow";
  status: "ok" | "error";
  inputText: string;
  outputText: string;
  errorMessage: string | null;
  modelId: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  environment: string | null;
  promptVersion: string | null;
  feedbackScore: number | null;
  steps: ProjectAgentRunStepRecord[];
};

export function extractAppErrorSignals(
  traceId: string,
  spans: readonly ParsedSpan[],
): MonitoringSignal[] {
  const signals: MonitoringSignal[] = [];
  for (const span of spans) {
    if (!span.error) continue;
    const service = firstString(span.resourceAttrs, "service.name") ?? "app";
    const version = firstString(span.resourceAttrs, "service.version");
    const env = firstString(
      span.resourceAttrs,
      "deployment.environment.name",
      "deployment.environment",
    );
    const route = firstString(span.attrs, "http.route", "url.path", "http.target");
    const title = redactOtelText(
      `${service}: ${span.errorMessage ?? span.name}${route ? ` (${route})` : ""}`,
    ).slice(0, 300);
    const fingerprint = monitoringDigest([
      "otel",
      service,
      span.name,
      route ?? "",
      span.errorMessage?.slice(0, 120) ?? "",
    ]);
    const context = JSON.stringify({
      source: "opentelemetry",
      traceId,
      service,
      ...(version ? { version } : {}),
      ...(env ? { environment: env } : {}),
      span: span.name,
      durationMs: span.durationMs,
      ...(route ? { route } : {}),
      ...(span.errorMessage ? { error: span.errorMessage } : {}),
    });
    signals.push({
      fingerprint,
      title,
      reference: null,
      context: context.slice(0, 8_000),
      ignored: false,
    });
  }
  return signals;
}

function buildTraceSteps(
  spans: readonly ParsedSpan[],
  rootSpanId: string,
  capturePayloads: boolean,
): ProjectAgentRunStepRecord[] {
  return spans
    .filter((s) => s.spanId !== rootSpanId || spans.length === 1)
    .slice(0, 20)
    .map((s) => {
      const op = firstString(s.attrs, "gen_ai.operation.name", "openinference.span.kind") ?? "";
      const kind: ProjectAgentRunStepRecord["kind"] =
        op === "execute_tool" || op.toLowerCase().includes("tool") || s.attrs["gen_ai.tool.name"]
          ? "tool"
          : op.toLowerCase().includes("workflow")
            ? "workflow-step"
            : "model";
      const stepName = firstString(s.attrs, "gen_ai.tool.name", "gen_ai.request.model") ?? s.name;
      const stepInput = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.arguments", "input.value")
        : null;
      const stepOutput = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.result", "output.value")
        : null;
      return {
        id: s.spanId,
        kind,
        name: stepName.slice(0, 100),
        status: s.error ? "error" : "ok",
        durationMs: s.durationMs,
        ...(stepInput ? { inputPreview: redactOtelText(stepInput).slice(0, 300) } : {}),
        ...(stepOutput ? { outputPreview: redactOtelText(stepOutput).slice(0, 300) } : {}),
        ...(s.errorMessage ? { error: s.errorMessage.slice(0, 300) } : {}),
      };
    });
}

function sumSpanTokens(spans: readonly ParsedSpan[]) {
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  for (const s of spans) {
    const inTok = firstNumber(
      s.attrs,
      "gen_ai.usage.input_tokens",
      "gen_ai.usage.prompt_tokens",
      "llm.token_count.prompt",
    );
    const outTok = firstNumber(
      s.attrs,
      "gen_ai.usage.output_tokens",
      "gen_ai.usage.completion_tokens",
      "llm.token_count.completion",
    );
    if (inTok !== null) inputTokens = (inputTokens ?? 0) + Math.max(0, Math.round(inTok));
    if (outTok !== null) outputTokens = (outputTokens ?? 0) + Math.max(0, Math.round(outTok));
  }
  return { inputTokens, outputTokens };
}

function buildAgentRegressionSignal(trace: OtelAgentTrace): MonitoringSignal | null {
  const anyError = trace.status === "error";
  const isLowScore = trace.feedbackScore !== null && trace.feedbackScore < 0.5;
  if (!anyError && !isLowScore) return null;

  const reason = anyError
    ? (trace.errorMessage ?? "Agent execution error")
    : `Low feedback score (${Math.round((trace.feedbackScore ?? 0) * 100)}%)`;
  const regTitle = redactOtelText(
    `Agent regression: ${trace.entityName}${trace.promptVersion ? ` (${trace.promptVersion})` : ""} — ${reason}`,
  ).slice(0, 300);
  const fingerprint = monitoringDigest([
    "otel-agent",
    trace.entityName,
    trace.promptVersion ?? "",
    anyError ? "error" : "low-score",
  ]);
  return {
    fingerprint,
    title: regTitle,
    reference: null,
    context: JSON.stringify({
      source: "opentelemetry-agent",
      traceId: trace.traceId,
      agent: trace.entityName,
      ...(trace.promptVersion ? { promptVersion: trace.promptVersion } : {}),
      ...(trace.environment ? { environment: trace.environment } : {}),
      ...(trace.modelId ? { modelId: trace.modelId } : {}),
      ...(trace.feedbackScore !== null ? { feedbackScore: trace.feedbackScore } : {}),
      ...(trace.errorMessage ? { error: trace.errorMessage } : {}),
      durationMs: trace.durationMs,
      input: trace.inputText.slice(0, 1_200),
      ...(trace.outputText ? { output: trace.outputText.slice(0, 1_200) } : {}),
    }).slice(0, 8_000),
    ignored: false,
  };
}

function mergeTraceAttributes(
  rootSpan: ParsedSpan,
  spans: readonly ParsedSpan[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...rootSpan.resourceAttrs,
    ...rootSpan.attrs,
  };
  for (const s of spans) {
    for (const [k, v] of Object.entries(s.attrs)) {
      if (merged[k] === undefined) merged[k] = v;
    }
  }
  return merged;
}

export function buildGenAiTraceAndSignal(
  traceId: string,
  spans: readonly ParsedSpan[],
  options: { capturePayloads: boolean },
): { trace: OtelAgentTrace; regressionSignal: MonitoringSignal | null } | null {
  const rootSpan =
    spans.find((s) => !s.parentSpanId && s.isGenAi) ??
    spans.find((s) => !s.parentSpanId) ??
    spans.find((s) => s.isGenAi) ??
    spans[0];
  if (!rootSpan) return null;

  const mergedAttrs = mergeTraceAttributes(rootSpan, spans);
  const entityName = (
    firstString(
      mergedAttrs,
      "gen_ai.agent.name",
      "gen_ai.agent.id",
      "mastra.agent.name",
      "mastra.workflow.id",
      "service.name",
    ) ?? rootSpan.name
  ).slice(0, 120);

  const isWorkflow = Boolean(
    mergedAttrs["mastra.workflow.id"] || mergedAttrs["gen_ai.operation.name"] === "workflow",
  );
  const modelId = firstString(
    mergedAttrs,
    "gen_ai.request.model",
    "gen_ai.response.model",
    "llm.model_name",
  );
  const environment = firstString(
    mergedAttrs,
    "deployment.environment.name",
    "deployment.environment",
    "environment",
  );
  const promptVersion = firstString(
    mergedAttrs,
    "gen_ai.prompt.version",
    "experiment.variant",
    "kabiro.variant",
    "service.version",
  );
  const rawScore = firstNumber(
    mergedAttrs,
    "gen_ai.evaluation.score",
    "feedback.score",
    "user.feedback.score",
  );
  const feedbackScore = rawScore !== null ? Math.min(1, Math.max(0, rawScore)) : null;
  const { inputTokens, outputTokens } = sumSpanTokens(spans);

  const rawInput =
    firstString(
      mergedAttrs,
      "gen_ai.prompt",
      "gen_ai.input.messages",
      "input.value",
      "llm.input",
    ) ?? extractEventContent(spans, "gen_ai.user.message", "gen_ai.content.prompt");
  const rawOutput =
    firstString(
      mergedAttrs,
      "gen_ai.completion",
      "gen_ai.output.messages",
      "output.value",
      "llm.output",
    ) ?? extractEventContent(spans, "gen_ai.choice", "gen_ai.content.completion");

  const inputText =
    options.capturePayloads && rawInput
      ? redactOtelText(rawInput).slice(0, 4_000)
      : `[OTel metadata · ${rootSpan.name}]`;
  const outputText =
    options.capturePayloads && rawOutput ? redactOtelText(rawOutput).slice(0, 8_000) : "";

  const anyError = spans.some((s) => s.error);
  const errorMessage = spans.find((s) => s.errorMessage)?.errorMessage ?? null;
  const totalDuration = Math.max(rootSpan.durationMs, ...spans.map((s) => s.durationMs));

  const trace: OtelAgentTrace = {
    traceId,
    entityName,
    kind: isWorkflow ? "workflow" : "chat",
    status: anyError ? "error" : "ok",
    inputText,
    outputText,
    errorMessage,
    modelId: modelId ? modelId.slice(0, 160) : null,
    durationMs: totalDuration,
    inputTokens,
    outputTokens,
    environment: environment ? environment.slice(0, 64) : null,
    promptVersion: promptVersion ? promptVersion.slice(0, 64) : null,
    feedbackScore,
    steps: buildTraceSteps(spans, rootSpan.spanId, options.capturePayloads),
  };

  return { trace, regressionSignal: buildAgentRegressionSignal(trace) };
}
