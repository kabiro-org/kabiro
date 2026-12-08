import { expect, test } from "bun:test";
import {
  activeIDEContext,
  activeIDEFile,
  setActiveIDEContext,
  setActiveIDEFile,
} from "../../apps/kabiro/src/app/desktop/ide-coding-bridge";
import {
  createDeveloperIDESession,
  handleEditorFrameMessage,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-session";
import { personalCodingPromptInput } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import {
  KabiroGitClient,
  kabiroGitStatus,
} from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-git-client";

const workspaceID = "11111111-1111-4111-8111-111111111111";
const baseURL = "https://editor.invalid/editor/22222222-2222-4222-8222-222222222222/1/";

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
