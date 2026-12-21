import { expect, test } from "bun:test";
import { changeIdentity } from "./digests";
import { parseSystemContract, SystemContractError } from "./system-contract";
import { implementationInput } from "./ticket";

test("changeIdentity, implementationInput reasoning guard, and System Contract security", () => {
  const [t, a] = [crypto.randomUUID(), crypto.randomUUID()];
  expect(changeIdentity(t, a)).toEqual(changeIdentity(t, a));
  expect(changeIdentity(t, a).branchName).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);

  const base = { revisionId: crypto.randomUUID() };
  expect(implementationInput.safeParse(base).success).toBe(true);
  for (const codingReasoning of ["none", "low", "", null])
    expect(implementationInput.safeParse({ ...base, codingReasoning }).success).toBe(false);
  expect(implementationInput.safeParse({ ...base, modelId: "unapproved" }).success).toBe(false);

  const app = {
    id: "web",
    label: "Web",
    command: ["node", "src/server.mjs"],
    port: 4_300,
    healthPath: "/health",
  };
  const valid = { version: 1, primaryApp: "web", apps: [app] };
  expect(parseSystemContract(JSON.stringify(valid)).primaryApp).toBe("web");
  for (const bad of [
    { ...valid, apps: [{ ...app, command: "node src/server.mjs" }] },
    { ...valid, apps: [{ ...app, command: [] }] },
    { ...valid, resources: { memory: "2Gi" } },
    { ...valid, apps: [app, { ...app, id: "worker" }] },
    { ...valid, primaryApp: "api" },
  ])
    expect(() => parseSystemContract(JSON.stringify(bad))).toThrow(SystemContractError);
});
