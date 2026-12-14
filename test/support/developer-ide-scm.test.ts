import { describe, expect, test } from "bun:test";
import {
  activeIDEFile,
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
const gitPrefix = `/editor/22222222-2222-4222-8222-222222222222/1/__kabiro/workspaces/${workspaceID}/git`;

describe("developer IDE Git client & SCM bridge", () => {
  test("Git operations retain exact Workspace path and never retry a lost mutation", async () => {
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
    expect(calls[0]?.path).toBe(`${gitPrefix}/commit`);
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual(body);
  });

  test("Git status validates commit hashes and file entries strictly", () => {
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

  test("Git client handles show, stage, commit, branch-create, push, and enriched status", async () => {
    const paths: string[] = [];
    const client = new KabiroGitClient(
      async (input) => {
        const path = String(input);
        const action = path.split("/").at(-1) ?? "";
        paths.push(path);
        if (action === "show")
          return Response.json({ content: "export default {};\n", exists: true });
        return Response.json({
          head: "c".repeat(40),
          branch: action === "branch-create" ? "feat/devex" : "main",
          defaultBranch: "main",
          workspaceKind: "personal",
          files: action === "commit" ? [] : [{ path: "src/app.ts", status: "M " }],
          branches: ["main", "feat/devex"],
          baseFiles: [{ path: "src/app.ts", status: "M " }],
          commits: [
            { sha: "c".repeat(40), subject: "Polish SCM", author: "Dev", relativeDate: "1m ago" },
          ],
          stashes: action === "stash-push" ? [{ index: "stash@{0}", message: "WIP" }] : [],
        });
      },
      () => baseURL,
    );

    expect(await client.show(workspaceID, "src/app.ts", "HEAD")).toEqual({
      content: "export default {};\n",
      exists: true,
    });
    const staged = kabiroGitStatus(
      await client.request(workspaceID, "stage", {
        commandID: crypto.randomUUID(),
        path: "src/app.ts",
      }),
    );
    expect(staged.files[0]?.status).toBe("M ");
    expect(staged.baseFiles).toHaveLength(1);
    expect(staged.commits).toHaveLength(1);

    const committed = kabiroGitStatus(
      await client.request(workspaceID, "commit", {
        commandID: crypto.randomUUID(),
        expectedHead: "c".repeat(40),
        message: "Polish SCM",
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
    expect(paths).toEqual(
      ["show", "stage", "commit", "branch-create", "push"].map((a) => `${gitPrefix}/${a}`),
    );
  });

  test("IDE frame messages bridge active file (@file) and ticket Submit & Verify", () => {
    const observedFiles: Array<string | undefined> = [];
    const submittedWorkspaces: string[] = [];
    const frameContext = {
      workspaceID,
      selectedWorkspaceID: workspaceID,
      navigation: undefined,
      session: createDeveloperIDESession(),
      parsePreview: () => undefined,
      onPreview: () => {},
      onNavigationOutcome: undefined,
      onActiveFile: (id: string, path: string | undefined) => {
        setActiveIDEFile(path ? { workspaceID: id, path } : undefined);
        observedFiles.push(path);
      },
      onSubmitTicket: (id: string) => submittedWorkspaces.push(id),
      onReady: () => {},
      onWorkspaceSelected: () => {},
    };

    handleEditorFrameMessage(
      { type: "kabiro:active-file", workspaceID, path: "src/pages/index.astro" },
      frameContext,
    );
    expect(observedFiles).toEqual(["src/pages/index.astro"]);
    expect(activeIDEFile()).toEqual({ workspaceID, path: "src/pages/index.astro" });

    handleEditorFrameMessage({ type: "kabiro:submit-ticket", workspaceID }, frameContext);
    expect(submittedWorkspaces).toEqual([workspaceID]);

    const parsedPrompt = personalCodingPromptInput.parse({
      text: "[Active file: src/pages/index.astro]\nAdd a clean header",
      mode: "build",
    });
    expect(parsedPrompt.mode).toBe("build");
    expect(parsedPrompt.text).toContain("src/pages/index.astro");
    setActiveIDEFile(undefined);
  });
});
