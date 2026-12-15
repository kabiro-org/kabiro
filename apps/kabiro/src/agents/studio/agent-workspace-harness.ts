export const WORKSPACE_RESULT_MARKER = "__KABIRO_AGENT_RUN_RESULT__:";

/**
 * Bun harness executed inside the developer's running workspace container.
 * Imports the project's Mastra entrypoint (`src/mastra/index.{ts,js,mjs}`),
 * resolves the target agent, invokes `agent.generate(...)`, captures UI resources,
 * measures real tool latencies, and passes structured output objects to scorers.
 */
export const WORKSPACE_MASTRA_HARNESS = `
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
const marker = "${WORKSPACE_RESULT_MARKER}";
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const emit = (payload) => console.log(marker + JSON.stringify(payload));
const mastraRoot = process.env.KABIRO_AGENT_MASTRA_ROOT || "src/mastra";
const slug = (process.env.KABIRO_AGENT_SLUG || "").toLowerCase();
const message = process.env.KABIRO_AGENT_MESSAGE || "";
const history = JSON.parse(process.env.KABIRO_AGENT_HISTORY || "[]");
const scorerIds = JSON.parse(process.env.KABIRO_AGENT_SCORERS || "[]");
const startedAt = Date.now();
try {
  let mod = null, importError = null;
  for (const f of ["index.ts", "index.js", "index.mjs"]) {
    const p = resolve(process.cwd(), mastraRoot, f);
    if (!existsSync(p)) continue;
    try { mod = await import(p); importError = null; break; }
    catch (err) { importError = err instanceof Error ? err.message : String(err); }
  }
  if (!mod) {
    emit(importError ? { found: false, reason: "compile-error", error: String(importError).slice(0, 1500) } : { found: false, reason: "not-found" });
    process.exit(0);
  }
  const host = mod.mastra ?? mod.default;
  const target = norm(slug);
  let agent = null;
  if (host?.getAgent) {
    try { agent = host.getAgent(slug); } catch {}
    const listAgentsFn = host.listAgents ?? host.getAgents;
    if (!agent && typeof listAgentsFn === "function") {
      for (const [k, v] of Object.entries(listAgentsFn.call(host) || {})) {
        if (norm(k) === target || norm(v?.id) === target || norm(v?.name) === target) { agent = v; break; }
      }
    }
  }
  if (!agent) {
    for (const [k, v] of Object.entries(mod)) {
      if (v && typeof v === "object" && typeof v.generate === "function" && (norm(k).includes(target) || norm(v.id) === target || norm(v.name) === target)) {
        agent = v; break;
      }
    }
  }
  if (!agent || typeof agent.generate !== "function") { emit({ found: false, reason: "not-found" }); process.exit(0); }
  const genStart = Date.now();
  const res = await agent.generate([...history.slice(-12), { role: "user", content: message }]);
  const totalGenMs = Math.max(1, Date.now() - genStart);
  const text = String(res?.text ?? "").trim();
  const usage = res?.usage || {};
  const appResources = mod.appResources || mod.mcpAppResources || {};
  const agentToolsMap = typeof agent.listTools === "function" ? (await agent.listTools().catch(() => ({}))) : (agent.tools || {});
  let mastraRootReal = "";
  try { mastraRootReal = realpathSync(resolve(process.cwd(), mastraRoot)); } catch {}
  const readSafeHtml = (candidate) => {
    if (!mastraRootReal || typeof candidate !== "string" || !candidate.toLowerCase().endsWith(".html")) return undefined;
    try {
      const resolved = realpathSync(resolve(mastraRootReal, candidate));
      return resolved.startsWith(mastraRootReal + sep) ? readFileSync(resolved, "utf8").slice(0, 64_000) : undefined;
    } catch { return undefined; }
  };
  const resolveUiHtml = (uri) => {
    if (typeof uri !== "string" || !uri.startsWith("ui://")) return undefined;
    const entry = appResources[uri];
    if (typeof entry?.html === "string") return entry.html.slice(0, 64_000);
    if (typeof entry?.htmlPath === "string") { const s = readSafeHtml(entry.htmlPath); if (s) return s; }
    const uiSlug = uri.replace(/^ui:\\/\\//, "").split("/").pop()?.replace(/[^a-zA-Z0-9_-]/g, "");
    return uiSlug ? readSafeHtml("ui/" + uiSlug + ".html") : undefined;
  };
  const stepToolResults = Array.isArray(res?.steps)
    ? res.steps.flatMap((s) => (Array.isArray(s?.toolResults) ? s.toolResults : []))
    : [];
  const rawToolResults = stepToolResults.length > 0 ? stepToolResults : (Array.isArray(res?.toolResults) ? res.toolResults : []);
  const toolResults = rawToolResults.slice(0, 16);
  const collectedSources = [];
  const steps = toolResults.map((tr) => {
    const toolName = String(tr?.toolName || tr?.name || "tool");
    const toolDef = Object.values(agentToolsMap || {}).find((t) => t && (t.id === toolName || t.name === toolName));
    const rawResult = tr?.result;
    if (rawResult && typeof rawResult === "object" && Array.isArray(rawResult.sources)) {
      for (const src of rawResult.sources) if (src && typeof src.url === "string") collectedSources.push(src);
    }
    const uiResourceUri = rawResult?._meta?.ui?.resourceUri || toolDef?.mcp?._meta?.ui?.resourceUri || undefined;
    const uiHtml = resolveUiHtml(uiResourceUri);
    const rawStructured = rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
      ? (rawResult.structuredContent && typeof rawResult.structuredContent === "object" ? rawResult.structuredContent : rawResult)
      : undefined;
    let structuredContent;
    if (rawStructured) {
      try {
        const s = JSON.stringify(rawStructured);
        if (s && s.length <= 32_768) structuredContent = JSON.parse(s);
      } catch {}
    }
    const measuredMs = typeof tr?.durationMs === "number" && tr.durationMs > 0
      ? Math.round(tr.durationMs)
      : Math.max(1, Math.round(totalGenMs / Math.max(1, toolResults.length + 1)));
    return {
      id: crypto.randomUUID(), kind: "tool", name: toolName, status: "ok", durationMs: measuredMs,
      inputPreview: JSON.stringify(tr?.args ?? "").slice(0, 300),
      outputPreview: JSON.stringify(rawResult ?? "").slice(0, 400),
      ...(structuredContent ? { structuredContent } : {}),
      ...(uiResourceUri ? { uiResourceUri } : {}),
      ...(uiHtml ? { uiHtml } : {}),
    };
  });
  const scorerResults = [];
  const listScorersFn = host?.listScorers ?? host?.getScorers;
  if (Array.isArray(scorerIds) && scorerIds.length > 0 && typeof listScorersFn === "function") {
    const scorerOutput = collectedSources.length > 0 ? { text, sources: collectedSources } : text;
    for (const [sk, sv] of Object.entries(listScorersFn.call(host) || {})) {
      const sid = String(sv?.id || sk);
      if (!scorerIds.some((w) => norm(w) === norm(sid) || norm(w) === norm(sk)) || typeof sv?.run !== "function") continue;
      try {
        const out = await sv.run({ input: message, output: scorerOutput });
        if (typeof out?.score === "number") scorerResults.push({ id: sid, score: out.score, reason: typeof out?.reason === "string" ? out.reason : undefined });
      } catch {}
    }
  }
  emit({
    found: true, ok: true, outputText: text, sourcesCount: collectedSources.length,
    modelId: String(res?.response?.modelId || agent?.model || "workspace-mastra"),
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : (typeof usage.promptTokens === "number" ? usage.promptTokens : null),
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : (typeof usage.completionTokens === "number" ? usage.completionTokens : null),
    steps, scorerResults,
  });
} catch (err) {
  emit({ found: false, error: err instanceof Error ? err.message : String(err) });
}
`.trim();
