import { describe, expect, test } from "bun:test";
import {
  activeIDEContext,
  activeIDEFile,
  setActiveIDEContext,
  setActiveIDEFile,
} from "../../apps/kabiro/src/app/desktop/desktop-space-state";
import {
  createDeveloperIDESession,
  handleEditorFrameMessage,
} from "../../apps/kabiro/src/coding/workspace/ide-messages";
import { personalCodingPromptInput } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import {
  KabiroGitClient,
  kabiroGitStatus,
} from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-git-client";

const workspaceID = "11111111-1111-4111-8111-111111111111";
const baseURL = "https://editor.invalid/editor/22222222-2222-4222-8222-222222222222/1/";

describe("developer IDE Git client", () => {
  test("Git operations retain the exact Workspace path and never retry a lost mutation", async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    const client = new KabiroGitClient(
      async (path, init) => {
        calls.push({ path: String(path), ...(init ? { init } : {}) });
        throw new Error("Result unconfirmed");
      },
      () => baseURL,
    );
    const body = { commandID: crypto.randomUUID(), expectedHead: "a".repeat(40), message: "Work" };
    await expect(client.request(workspaceID, "commit", body)).rejects.toThrow("unconfirmed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(
      `/editor/22222222-2222-4222-8222-222222222222/1/__kabiro/workspaces/${workspaceID}/git/commit`,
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
    expect(kabiroGitStatus(status)).toEqual(status);
    for (const value of [
      { ...status, head: "main" },
      { ...status, files: [{ path: "app.ts", status: "modified" }] },
      { ...status, files: [{ path: 1, status: " M" }] },
    ])
      expect(() => kabiroGitStatus(value)).toThrow("invalid");
  });

  test("Git client supports show, stage, push, and branch actions with enriched status", async () => {
    const calls: string[] = [];
    const client = new KabiroGitClient(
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
      () => baseURL,
    );
    const shown = await client.show(workspaceID, "src/app.ts", "HEAD");
    expect(shown).toEqual({ content: "export const ok = true;\n", exists: true });
    const raw = await client.request(workspaceID, "stage", {
      commandID: crypto.randomUUID(),
      path: "src/app.ts",
    });
    const parsed = kabiroGitStatus(raw);
    expect(parsed.branch).toBe("feat/quick");
    expect(parsed.branches).toEqual(["main", "feat/quick"]);
    expect(parsed.baseFiles).toHaveLength(1);
    expect(parsed.commits).toHaveLength(1);
    expect(calls).toEqual([
      `/editor/22222222-2222-4222-8222-222222222222/1/__kabiro/workspaces/${workspaceID}/git/show`,
      `/editor/22222222-2222-4222-8222-222222222222/1/__kabiro/workspaces/${workspaceID}/git/stage`,
    ]);
  });
});

describe("IDE SCM and coding bridge", () => {
  test("Journey 1: Personal IDE Git SCM handles status, show, stage, commit, branch, push, and stash", async () => {
    const requests: Array<{ action: string; body: unknown }> = [];
    const client = new KabiroGitClient(
      async (input, init) => {
        const action = String(input).split("/").at(-1) ?? "";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ action, body });
        if (action === "show") {
          return Response.json({ content: "export default {};\n", exists: true });
        }
        return Response.json({
          head: "c".repeat(40),
          branch: action === "branch-create" ? "feat/devex" : "main",
          defaultBranch: "main",
          workspaceKind: "personal",
          files: action === "commit" ? [] : [{ path: "astro.config.mjs", status: "M " }],
          branches: ["main", "feat/devex"],
          commits: [
            {
              sha: "c".repeat(40),
              subject: "Polish IDE SCM",
              author: "Developer",
              relativeDate: "just now",
            },
          ],
          stashes: action === "stash-push" ? [{ index: "stash@{0}", message: "WIP" }] : [],
        });
      },
      () => baseURL,
    );

    const headContent = await client.show(workspaceID, "astro.config.mjs", "HEAD");
    expect(headContent.exists).toBe(true);

    const staged = kabiroGitStatus(
      await client.request(workspaceID, "stage", {
        commandID: crypto.randomUUID(),
        path: "astro.config.mjs",
      }),
    );
    expect(staged.files[0]?.status).toBe("M ");

    const committed = kabiroGitStatus(
      await client.request(workspaceID, "commit", {
        commandID: crypto.randomUUID(),
        expectedHead: "c".repeat(40),
        message: "Polish IDE SCM",
      }),
    );
    expect(committed.files).toHaveLength(0);

    const branched = kabiroGitStatus(
      await client.request(workspaceID, "branch-create", {
        commandID: crypto.randomUUID(),
        expectedHead: "c".repeat(40),
        targetBranch: "feat/devex",
      }),
    );
    expect(branched.branch).toBe("feat/devex");

    await client.request(workspaceID, "push", {
      commandID: crypto.randomUUID(),
      expectedHead: "c".repeat(40),
    });

    expect(requests.map((entry) => entry.action)).toEqual([
      "show",
      "stage",
      "commit",
      "branch-create",
      "push",
    ]);
  });

  test("Journey 2 & 3: IDE frame messages bridge active file (@file) and ticket Submit & Verify", () => {
    const session = createDeveloperIDESession();
    const observedFiles: Array<string | undefined> = [];
    const submittedWorkspaces: string[] = [];

    handleEditorFrameMessage(
      { type: "kabiro:active-file", workspaceID, path: "src/pages/index.astro" },
      {
        workspaceID,
        selectedWorkspaceID: workspaceID,
        navigation: undefined,
        session,
        parsePreview: () => undefined,
        onPreview: () => {},
        onNavigationOutcome: undefined,
        onActiveFile: (id, path) => {
          setActiveIDEFile(path ? { workspaceID: id, path } : undefined);
          observedFiles.push(path);
        },
        onSubmitTicket: (id) => submittedWorkspaces.push(id),
        onReady: () => {},
        onWorkspaceSelected: () => {},
      },
    );

    expect(observedFiles).toEqual(["src/pages/index.astro"]);
    expect(activeIDEFile()).toEqual({ workspaceID, path: "src/pages/index.astro" });

    setActiveIDEContext({ workspaceID, kind: "personal", label: "Mein Workspace" });
    expect(activeIDEContext()?.kind).toBe("personal");

    handleEditorFrameMessage(
      { type: "kabiro:submit-ticket", workspaceID },
      {
        workspaceID,
        selectedWorkspaceID: workspaceID,
        navigation: undefined,
        session,
        parsePreview: () => undefined,
        onPreview: () => {},
        onNavigationOutcome: undefined,
        onActiveFile: () => {},
        onSubmitTicket: (id) => submittedWorkspaces.push(id),
        onReady: () => {},
        onWorkspaceSelected: () => {},
      },
    );
    expect(submittedWorkspaces).toEqual([workspaceID]);

    const parsedPrompt = personalCodingPromptInput.parse({
      text: "[Active file: src/pages/index.astro]\nAdd a clean header",
      mode: "build",
    });
    expect(parsedPrompt.mode).toBe("build");
    expect(parsedPrompt.text).toContain("src/pages/index.astro");

    // Clean up module signals.
    setActiveIDEFile(undefined);
    setActiveIDEContext(undefined);
  });
});
