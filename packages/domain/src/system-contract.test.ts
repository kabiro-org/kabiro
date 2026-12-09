import { parseSystemContract, SystemContractError } from "./system-contract";
import { expect, test } from "bun:test";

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
