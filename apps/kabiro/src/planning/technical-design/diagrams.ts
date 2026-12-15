import { z } from "zod";
import { architectureDiagramInput, type TechnicalDesignContent } from "#domain/requirement";
import { runBounded } from "../../shared/run-bounded";

export const diagramRendererVersion = "plantuml-mcp-js@0.2.4/viz@3.31.0";
const DIAGRAM_WORKER_URL = new URL("./diagram-worker.ts", import.meta.url).href;
const MAX_CONCURRENT_DIAGRAMS = 2;
let activeDiagrams = 0;

const renderedDiagram = z.object({
  valid: z.boolean(),
  svg: z.string().max(512_000).optional(),
  errorMessage: z.string().optional(),
});

class DiagramRenderFailure extends Error {
  constructor(
    readonly reason: "busy" | "unavailable" | "invalid" | "timeout" | "unsafe",
    message: string,
  ) {
    super(message);
    this.name = "DiagramRenderFailure";
  }
}

export async function renderArchitectureDiagram(
  diagram: TechnicalDesignContent["diagrams"][number],
): Promise<string> {
  architectureDiagramInput.parse(diagram);
  if (activeDiagrams >= MAX_CONCURRENT_DIAGRAMS)
    throw new DiagramRenderFailure(
      "busy",
      "Diagram rendering is busy. Try again after it finishes.",
    );
  activeDiagrams++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      worker = new globalThis.Worker(DIAGRAM_WORKER_URL, { env: {}, preload: [] });
    } catch {
      throw new DiagramRenderFailure("unavailable", "The diagram renderer could not start.");
    }
    const running = worker;
    const data = await new Promise<{ result?: unknown; error?: string }>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new DiagramRenderFailure("timeout", "The diagram took too long to render.")),
        10_000,
      );
      running.onmessage = (event: MessageEvent<{ result?: unknown; error?: string }>) =>
        resolve(event.data);
      running.onerror = () =>
        reject(new DiagramRenderFailure("unavailable", "The diagram renderer failed."));
      running.postMessage({ source: diagram.source });
    });
    const result = renderedDiagram.safeParse(data.result);
    if (!result.success || !result.data.valid || !result.data.svg) {
      throw new DiagramRenderFailure(
        result.success && !result.data.valid ? "invalid" : "unavailable",
        data.error ?? "Correct the PlantUML diagram before saving.",
      );
    }
    const svg = result.data.svg;
    if (
      !svg.includes("<svg") ||
      /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|@import|url\(\s*["']?(?!#)|<(?:script|foreignObject|iframe|image|audio|video|animate|animateTransform|animateMotion|set|handler|listener)\b|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?!#)/i.test(
        svg,
      )
    ) {
      throw new DiagramRenderFailure(
        "unsafe",
        "The diagram contains unsupported active or external content.",
      );
    }
    return svg;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    worker?.terminate();
    activeDiagrams--;
  }
}

export function renderArchitectureDiagrams(content: TechnicalDesignContent): Promise<string[]>;
export function renderArchitectureDiagrams(
  content: TechnicalDesignContent,
  options: { allowUnrendered: true },
): Promise<(string | null)[]>;
export async function renderArchitectureDiagrams(
  content: TechnicalDesignContent,
  options?: { allowUnrendered: true },
) {
  const diagrams = content.diagrams;
  if (diagrams.length === 0) return [];
  const renders = new Array<string | null>(diagrams.length);
  const renderOne = async (diagram: TechnicalDesignContent["diagrams"][number]) => {
    try {
      return await renderArchitectureDiagram(diagram);
    } catch (cause) {
      // Only a failed optional rendering can be retained as unavailable.
      // Source validation, unsafe SVG and unexpected publication errors remain hard failures.
      if (
        !options?.allowUnrendered ||
        !(cause instanceof DiagramRenderFailure) ||
        cause.reason === "unsafe"
      )
        throw cause;
      return null;
    }
  };

  await runBounded(
    diagrams,
    Math.max(1, MAX_CONCURRENT_DIAGRAMS - activeDiagrams),
    async (diagram, index) => {
      renders[index] = await renderOne(diagram);
    },
  );
  return renders;
}
