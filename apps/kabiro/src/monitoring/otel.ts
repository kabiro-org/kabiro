import { createHmac } from "node:crypto";
import {
  buildGenAiTraceAndSignal,
  extractAppErrorSignals,
  type OtelAgentTrace,
} from "./otel-agent-trace";
import { extractSpansByTrace } from "./otel-spans";
import { extractServiceTelemetry, type OtelServiceTopologyDelta } from "./otel-topology";
import type { MonitoringSignal } from "./payload";

export type { OtelAgentTrace } from "./otel-agent-trace";
export { redactOtelText } from "./otel-spans";
export {
  mergeObservedOtelTopology,
  type OtelServiceTopologyDelta,
} from "./otel-topology";

export function deriveDeployOtelToken(input: {
  signingKey: string;
  projectId: string;
  hookId: string;
  hookVersion: number;
}): string {
  return createHmac("sha256", input.signingKey)
    .update(`kabiro-deploy-otel-v1:${input.projectId}:${input.hookId}:${input.hookVersion}`)
    .digest("base64url");
}

/**
 * Parses standard OTLP/HTTP JSON (`resourceSpans`) into two unified Kabiro streams:
 * 1. `signals` — non-GenAI application error spans routed to `monitoring_incident` (diagnosis -> ticket/autofix).
 * 2. `agentTraces` — GenAI/agent spans grouped by traceId routed to `project_agent_run` (`source: "production"`).
 */
export function parseOtlpTraces(
  payload: unknown,
  options: { capturePayloads: boolean },
): {
  signals: MonitoringSignal[];
  agentTraces: OtelAgentTrace[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const byTrace = extractSpansByTrace(payload);
  const signals: MonitoringSignal[] = [];
  const agentTraces: OtelAgentTrace[] = [];

  for (const [traceId, spans] of byTrace) {
    if (!spans.some((s) => s.isGenAi)) {
      signals.push(...extractAppErrorSignals(traceId, spans));
      continue;
    }
    const built = buildGenAiTraceAndSignal(traceId, spans, options);
    if (!built) continue;
    agentTraces.push(built.trace);
    if (built.regressionSignal) signals.push(built.regressionSignal);
  }

  return {
    signals: signals.slice(0, 25),
    agentTraces: agentTraces.slice(0, 50),
    serviceTelemetry: extractServiceTelemetry(byTrace),
  };
}
