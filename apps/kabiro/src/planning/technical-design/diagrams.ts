import { z } from "zod";
import { architectureDiagramInput, type TechnicalDesignContent } from "#domain/requirement";
import { createIsolatedWorkerRunner } from "../isolated-worker";

export const diagramRendererVersion = "plantuml-mcp-js@0.2.4/viz@3.31.0";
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

const diagramWorker = createIsolatedWorkerRunner({
  scriptURL: new URL("./diagram-worker.ts", import.meta.url).href,
  maxConcurrent: 2,
  timeoutMs: 10_000,
  busyError: () =>
    new DiagramRenderFailure("busy", "Diagram rendering is busy. Try again after it finishes."),
  startError: () =>
    new DiagramRenderFailure("unavailable", "The diagram renderer could not start."),
  timeoutError: () => new DiagramRenderFailure("timeout", "The diagram took too long to render."),
  workerError: () => new DiagramRenderFailure("unavailable", "The diagram renderer failed."),
});

export function renderArchitectureDiagram(
  diagram: TechnicalDesignContent["diagrams"][number],
): Promise<string> {
  architectureDiagramInput.parse(diagram);
  return diagramWorker.run<{ result?: unknown; error?: string }, string>(
    { source: diagram.source },
    (data) => {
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
    },
  );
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
  let nextIndex = 0;
  let failure: unknown;
  let failed = false;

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

  const workerCount = Math.min(
    Math.max(1, diagramWorker.maxConcurrent - diagramWorker.active),
    diagrams.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failed) {
        const index = nextIndex++;
        if (index >= diagrams.length) return;
        const diagram = diagrams[index];
        if (!diagram) return;
        try {
          renders[index] = await renderOne(diagram);
        } catch (cause) {
          if (!failed) {
            failed = true;
            failure = cause;
          }
          return;
        }
      }
    }),
  );
  if (failed) throw failure;
  return renders;
}
