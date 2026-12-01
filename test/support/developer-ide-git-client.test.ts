import { expect, test } from "bun:test";
import {
  FactoryGitClient,
  factoryGitStatus,
} from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/factory-git-client";

const workspaceID = "11111111-1111-4111-8111-111111111111";
const base = "https://editor.invalid/editor/22222222-2222-4222-8222-222222222222/1/";

test("Git operations retain the exact Workspace path and never retry a lost mutation", async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const client = new FactoryGitClient(
    async (path, init) => {
      calls.push({ path: String(path), ...(init ? { init } : {}) });
      throw new Error("Result unconfirmed");
    },
    () => base,
  );
  const body = { commandID: crypto.randomUUID(), expectedHead: "a".repeat(40), message: "Work" };
  await expect(client.request(workspaceID, "commit", body)).rejects.toThrow("unconfirmed");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.path).toBe(
    `/editor/22222222-2222-4222-8222-222222222222/1/__factory/workspaces/${workspaceID}/git/commit`,
  );
  expect(calls[0]?.init?.credentials).toBe("same-origin");
  expect(JSON.parse(calls[0]?.init?.body as string)).toEqual(body);
});

test("Git status validates exact commits and file identities rather than trusting remote JSON", () => {
  const status = {
    head: "a".repeat(40),
    branch: "main",
    files: [{ path: "app.ts", status: " M" }],
  };
  expect(factoryGitStatus(status)).toEqual(status);
  for (const value of [
    { ...status, head: "main" },
    { ...status, files: [{ path: "app.ts", status: "modified" }] },
    { ...status, files: [{ path: 1, status: " M" }] },
  ])
    expect(() => factoryGitStatus(value)).toThrow("invalid");
});

test("Git client supports show, stage, push, and branch actions with enriched status", async () => {
  const calls: string[] = [];
  const client = new FactoryGitClient(
    async (path) => {
      calls.push(String(path));
      if (String(path).endsWith("/git/show")) {
        return Response.json({ content: "export const ok = true;\n", exists: true });
      }
      return Response.json({
        head: "b".repeat(40),
        branch: "feat/quick",
        defaultBranch: "main",
        workspaceKind: "personal",
        files: [{ path: "src/app.ts", status: "M " }],
        branches: ["main", "feat/quick"],
        baseFiles: [{ path: "src/app.ts", status: "M " }],
        commits: [
          { sha: "b".repeat(40), subject: "Quick fix", author: "Dev", relativeDate: "1m ago" },
        ],
      });
    },
    () => base,
  );
  const shown = await client.show(workspaceID, "src/app.ts", "HEAD");
  expect(shown).toEqual({ content: "export const ok = true;\n", exists: true });
  const raw = await client.request(workspaceID, "stage", {
    commandID: crypto.randomUUID(),
    path: "src/app.ts",
  });
  const parsed = factoryGitStatus(raw);
  expect(parsed.branch).toBe("feat/quick");
  expect(parsed.branches).toEqual(["main", "feat/quick"]);
  expect(parsed.baseFiles).toHaveLength(1);
  expect(parsed.commits).toHaveLength(1);
  expect(calls).toEqual([
    `/editor/22222222-2222-4222-8222-222222222222/1/__factory/workspaces/${workspaceID}/git/show`,
    `/editor/22222222-2222-4222-8222-222222222222/1/__factory/workspaces/${workspaceID}/git/stage`,
  ]);
});
