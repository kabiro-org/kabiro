import { expect, test } from "bun:test";
import { changeIdentity } from "./digests";
import { parseSystemContract, SystemContractError } from "./system-contract";
import { implementationInput } from "./ticket";

test("changeIdentity, implementationInput reasoning guard, and System Contract security", () => {
  const t = crypto.randomUUID();
  expect(changeIdentity(t)).toEqual(changeIdentity(t));
  expect(changeIdentity(t).branchName).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);

  expect(implementationInput.safeParse({}).success).toBe(true);
  for (const codingReasoning of ["none", "low", "", null])
    expect(implementationInput.safeParse({ codingReasoning }).success).toBe(false);
  expect(implementationInput.safeParse({ modelId: "unapproved" }).success).toBe(false);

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
