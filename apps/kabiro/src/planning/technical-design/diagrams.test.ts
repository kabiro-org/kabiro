import { expect, test } from "bun:test";
import { architectureDiagramInput } from "#domain/requirement/technical-design";
import {
  diagramRendererVersion,
  renderArchitectureDiagram,
  renderArchitectureDiagrams,
} from "./diagrams";

const diagram = (source: string) => ({
  title: "Ticket planning",
  description: "Owned flow",
  source,
});
const design = (source: string) => ({
  context: "The existing setup should remain usable without private references.",
  proposedChanges: "Separate optional reference downloads from the normal setup.",
  decisions: ["Keep all existing verification assertions."],
  assumptions: [],
  risks: [],
  validation: [{ criterion: 1, check: "Run setup without private repository access." }],
  diagrams: [diagram(source)],
});

test("renderer metadata matches pins, renders safe PlantUML diagrams, isolates worker, and rejects unsafe/invalid content", async () => {
  const manifest = await Bun.file(new URL("../../../../../package.json", import.meta.url)).json();
  const plantuml = await Bun.file(
    new URL("./package.json", import.meta.resolve("@plantuml/mcp-js/engine.js")),
  ).json();
  const viz = await Bun.file(new URL("../package.json", import.meta.resolve("@viz-js/viz"))).json();
  expect(plantuml.version).toBe(manifest.dependencies["@plantuml/mcp-js"]);
  expect(viz.version).toBe(manifest.dependencies["@viz-js/viz"]);
  expect(diagramRendererVersion).toBe(`plantuml-mcp-js@${plantuml.version}/viz@${viz.version}`);

  const invalid = design("@startuml\nthis is invalid syntax\n@enduml");
  await expect(renderArchitectureDiagrams(invalid, { allowUnrendered: true })).resolves.toEqual([
    null,
  ]);
  expect(invalid.diagrams[0]?.source).toBe("@startuml\nthis is invalid syntax\n@enduml");
  await expect(
    renderArchitectureDiagrams(
      design("@startuml\n!includeurl https://example.invalid/private\n@enduml"),
      {
        allowUnrendered: true,
      },
    ),
  ).rejects.toThrow("self-contained PlantUML");

  const first = renderArchitectureDiagram(diagram("@startuml\nAlice -> Bob: First\n@enduml"));
  const second = renderArchitectureDiagram(diagram("@startuml\nAlice -> Bob: Second\n@enduml"));
  try {
    expect(
      await renderArchitectureDiagrams(design("@startuml\nAlice -> Bob: Third\n@enduml"), {
        allowUnrendered: true,
      }),
    ).toEqual([null]);
    expect(await first).toContain("<svg");
    expect(await second).toContain("<svg");
  } finally {
    await Promise.allSettled([first, second]);
  }

  for (const source of [
    "@startuml\n[Product] --> [Technical design]\n[Technical design] --> [Coding]\n@enduml",
    "@startuml\nUser -> Kabiro: Confirm requirements\nKabiro -> Planner: Read pinned code\nPlanner --> User: Technical design\n@enduml",
    "@startuml TicketPlanning\nUser -> Kabiro: Confirm requirements\n@enduml",
  ]) {
    const svg = await renderArchitectureDiagram(diagram(source));
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
    expect(svg).not.toContain("<script");
  }

  const OriginalWorker = globalThis.Worker;
  let options: Bun.WorkerOptions | undefined;
  globalThis.Worker = new Proxy(OriginalWorker, {
    construct(target, args) {
      options = args[1];
      return Reflect.construct(target, args);
    },
  });
  try {
    expect(
      await renderArchitectureDiagram(diagram("@startuml\nAlice -> Bob: Plan\n@enduml")),
    ).toContain("<svg");
    expect(options?.env).toEqual({});
    expect(options?.preload).toEqual([]);
  } finally {
    globalThis.Worker = OriginalWorker;
  }

  globalThis.Worker = new Proxy(OriginalWorker, {
    construct(target, args) {
      const worker = Reflect.construct(target, args) as Worker;
      worker.postMessage = () =>
        queueMicrotask(() =>
          worker.onmessage?.(
            new MessageEvent("message", {
              data: { result: { valid: true, svg: "<svg><script>alert(1)</script></svg>" } },
            }),
          ),
        );
      return worker;
    },
  });
  try {
    await expect(
      renderArchitectureDiagrams(design("@startuml\nAlice -> Bob: Safe input\n@enduml"), {
        allowUnrendered: true,
      }),
    ).rejects.toThrow("unsupported active or external content");
  } finally {
    globalThis.Worker = OriginalWorker;
  }

  for (const bad of [
    "@startuml\n!include example.puml\n@enduml",
    "@startuml\n!includeurl https://example.invalid/a\n@enduml",
    '@startuml\nAlice -> Bob: %getenv("SECRET")\n@enduml',
    "@startuml\n[External] [[https://example.invalid]]\n@enduml",
    "@startuml\nAlice -> Bob: <img:example.png>\n@enduml",
  ])
    expect(architectureDiagramInput.safeParse(diagram(bad)).success).toBe(false);
  await expect(
    renderArchitectureDiagram(diagram("@startuml\nthis is invalid syntax\n@enduml")),
  ).rejects.toThrow();
});
