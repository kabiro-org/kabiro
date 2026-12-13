import { expect, test } from "bun:test";
import { changeIdentity, implementationInput } from "./change";
import { parseSystemContract, SystemContractError } from "./system-contract";

test("changeIdentity is deterministic and implementationInput enforces coding reasoning bounds", () => {
  const [t, a] = [crypto.randomUUID(), crypto.randomUUID()];
  expect(changeIdentity(t, a)).toEqual(changeIdentity(t, a));
  expect(changeIdentity(t, a).branchName).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);

  const base = { commandId: crypto.randomUUID(), revisionId: crypto.randomUUID() };
  expect(implementationInput.parse(base)).toEqual(base);
  for (const codingReasoning of ["medium", "high", "xhigh", "max"] as const)
    expect(implementationInput.parse({ ...base, codingReasoning })).toEqual({
      ...base,
      codingReasoning,
    });
  for (const codingReasoning of ["none", "low", "", null])
    expect(implementationInput.safeParse({ ...base, codingReasoning }).success).toBe(false);
  expect(implementationInput.safeParse({ ...base, modelId: "unapproved" }).success).toBe(false);
});

test("System Contract parses valid declarations and rejects shell, unknown, duplicate, or missing apps", () => {
  const app = {
    id: "web",
    label: "Web",
    command: ["node", "src/server.mjs"],
    port: 4_300,
    healthPath: "/health",
  };
  const valid = { version: 1, primaryApp: "web", apps: [app] };
  const parsed = parseSystemContract(JSON.stringify(valid));
  expect([parsed.primaryApp, parsed.apps]).toEqual(["web", [app]]);

  for (const bad of [
    { ...valid, apps: [{ ...app, command: "node src/server.mjs" }] },
    { ...valid, apps: [{ ...app, command: ["sh", "-c", "node src/server.mjs"] }] },
    { ...valid, resources: { memory: "2Gi" } },
    { ...valid, apps: [app, { ...app, id: "worker" }] },
  ])
    expect(() => parseSystemContract(JSON.stringify(bad))).toThrow(SystemContractError);
  expect(() => parseSystemContract(JSON.stringify({ ...valid, primaryApp: "api" }))).toThrow(
    "Primary App must name one declared App",
  );
});
