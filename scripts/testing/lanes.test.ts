import { expect, test } from "bun:test";
import playwright from "../../playwright.config";
import {
  controllerBatchTimeoutMS,
  controllerNeedsDatabase,
  integrationLane,
  integrationNeedsApplicationBuild,
  laneSelections,
  planControllerBatches,
  resolveControllerWorkerCount,
} from "./lanes";

const intPath = (name: string) => `test/integration/${name}.test.ts`;

test("lane classification, database/build requirements, sharding, workers, batching, and timeouts", () => {
  for (const [name, lane, db, build] of [
    ["project-environment", "controllers"],
    ["native-skill-loading", "native"],
    ["substrate-adapter.native", "native", false, false],
    ["substrate-workspaces.native", "native", false, true],
    ["substrate-workspaces", "controllers", false, false],
    ["substrate-verification", "controllers", false],
    ["substrate-adapter", "controllers", false],
    ["openbao", "native", false, false],
    ["candidate-review-delivery", "controllers"],
    ["candidate-review", "controllers"],
    ["review-recording", "controllers"],
    ["session-archive-store", "controllers"],
    ["substrate-browser", "controllers", true, false],
    ["runtime-declared-apps", "controllers", false],
    ["example-feature.native", "native"],
  ] as Array<[string, "native" | "controllers", boolean?, boolean?]>) {
    const p = intPath(name);
    expect(integrationLane(p), name).toBe(lane);
    if (db !== undefined) expect(controllerNeedsDatabase(p), name).toBe(db);
    if (build !== undefined) expect(integrationNeedsApplicationBuild(p), name).toBe(build);
  }
  expect([intPath("substrate-adapter.native")].some(integrationNeedsApplicationBuild)).toBe(false);
  expect(
    [intPath("substrate-adapter.native"), intPath("substrate-workspaces.native")].some(
      integrationNeedsApplicationBuild,
    ),
  ).toBe(true);
  expect(playwright.grepInvert).toBeInstanceOf(RegExp);
  expect((playwright.grepInvert as RegExp).test("ticket journey real Luna @paid")).toBe(true);
  expect((playwright.grepInvert as RegExp).test("ticket journey personal rich draft")).toBe(false);

  for (const n of "attachments-store conversation-persistence schema-baseline native-project-entry server-function-knowledge server-function-workspaces server-function-attachments server-function-writer-review server-function-mcp-inputs server-function-setup server-function-skills server-function-settings example-baseline server-function-example".split(
    " ",
  ))
    expect(controllerNeedsDatabase(intPath(n)), n).toBe(false);
  for (const n of "bootstrap project-setup project-registration-authority server-function-authority".split(
    " ",
  ))
    expect(controllerNeedsDatabase(intPath(n)), n).toBe(true);
  for (const n of "attachments-store conversation-persistence schema-baseline project-registration-authority example-baseline mcp-library agent-turn-store inbox usage-policy workspace-commands".split(
    " ",
  ))
    expect(integrationNeedsApplicationBuild(intPath(n)), n).toBe(false);
  for (const n of ["server-function-runtime", "server-function-example"])
    expect(integrationNeedsApplicationBuild(intPath(n)), n).toBe(true);

  expect(laneSelections(["test/integration/change-agent-turns.test.ts", "--shard=1/2"])).toEqual({
    filters: ["test/integration/change-agent-turns.test.ts"],
    flags: ["--shard=1/2"],
  });
  expect(laneSelections(["--shard=2/2", "--list"])).toEqual({
    filters: [],
    flags: ["--shard=2/2"],
  });
  for (const args of [
    ["--shard=0/2"],
    ["--shard=3/2"],
    ["--shard=1/0"],
    ["--shard=one/two"],
    ["--shard=1/9007199254740992"],
    ["--shard=1/2", "--shard=2/2"],
  ])
    expect(() => laneSelections(args)).toThrow();

  for (const [fc, env, par, exp] of [
    [20, {}, 2, 2],
    [20, {}, 4, 2],
    [20, {}, 6, 3],
    [165, {}, 16, 4],
    [3, {}, 16, 3],
    [1, { KABIRO_CONTROLLER_WORKERS: "4" }, 16, 1],
    [20, { KABIRO_CONTROLLER_WORKERS: "3" }, 16, 3],
    [20, { KABIRO_CONTROLLER_WORKERS: "1" }, 16, 1],
    [5, { KABIRO_CONTROLLER_WORKERS: "8" }, 16, 5],
  ] as Array<[number, Record<string, string>, number, number]>)
    expect(resolveControllerWorkerCount(fc, env, par)).toBe(exp);
  for (const v of ["0", "-2", "four", "2.5"])
    expect(() => resolveControllerWorkerCount(20, { KABIRO_CONTROLLER_WORKERS: v }, 8)).toThrow(
      "KABIRO_CONTROLLER_WORKERS must be a positive integer",
    );

  expect(
    planControllerBatches(
      "epics schema-baseline attachments substrate-workspaces bootstrap conversation-persistence inbox substrate-factory-e2e"
        .split(" ")
        .map(intPath),
      2,
    ),
  ).toEqual(
    [
      ["schema-baseline"],
      ["conversation-persistence"],
      ["substrate-factory-e2e"],
      ["substrate-workspaces"],
      ["attachments", "bootstrap"],
      ["epics", "inbox"],
    ].map((b) => b.map(intPath)),
  );
  expect(planControllerBatches("g b a f e d c".split(" ").map(intPath))).toEqual([
    "a b c d e f".split(" ").map(intPath),
    [intPath("g")],
  ]);
  for (const bs of [0, -1, 1.5])
    expect(() => planControllerBatches([intPath("a")], bs)).toThrow(
      "Controller batch size must be a positive integer",
    );
  for (const [fc, ms] of [
    [1, 180_000],
    [4, 180_000],
    [5, 225_000],
    [6, 270_000],
    [8, 360_000],
    [0, 180_000],
  ] as const)
    expect(controllerBatchTimeoutMS(fc)).toBe(ms);
});
