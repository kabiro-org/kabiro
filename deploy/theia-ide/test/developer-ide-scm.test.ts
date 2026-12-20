import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { createDesktopWorkspaceStore } from "../../../apps/kabiro/src/app/desktop/desktop-space-state";
import { handleEditorFrameMessage } from "../../../apps/kabiro/src/coding/workspace/ide-messages";
import { personalCodingPromptInput } from "../../../apps/kabiro/src/coding/workspace/personal-coding";
import { KabiroGitClient } from "../kabiro-ide-extension/src/browser/kabiro-git-client";

const workspaceID = "11111111-1111-4111-8111-111111111111";
const baseURL = "https://editor.invalid/editor/22222222-2222-4222-8222-222222222222/1/";
const gitPrefix = `/editor/22222222-2222-4222-8222-222222222222/1/__kabiro/workspaces/${workspaceID}/git`;

describe("developer IDE Git client & SCM bridge", () => {
  test("Git client preserves paths, never retries lost mutations, coalesces reads, and handles SCM actions", async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    const failing = new KabiroGitClient(
      async (path, init) => {
        calls.push({ path: String(path), ...(init ? { init } : {}) });
        throw new Error("Result unconfirmed");
      },
      () => baseURL,
    );
    const body = { commandID: crypto.randomUUID(), expectedHead: "a".repeat(40), message: "Work" };
    await expect(failing.request(workspaceID, "commit", body)).rejects.toThrow("unconfirmed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(`${gitPrefix}/commit`);
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual(body);

    const paths: string[] = [];
    const client = new KabiroGitClient(
      async (input) => {
        const path = String(input);
        const action = path.split("/").at(-1) ?? "";
        paths.push(path);
        return action === "show"
          ? Response.json({ content: "export default {};\n", exists: true })
          : Response.json({
              head: "c".repeat(40),
              branch: action === "branch-create" ? "feat/devex" : "main",
              defaultBranch: "main",
              workspaceKind: "personal",
              files: action === "commit" ? [] : [{ path: "src/app.ts", status: "M " }],
              branches: ["main", "feat/devex"],
              baseFiles: [{ path: "src/app.ts", status: "M " }],
              stashes: action === "stash-push" ? [{ index: "stash@{0}", message: "WIP" }] : [],
            });
      },
      () => baseURL,
    );
    const [shownA, shownB] = await Promise.all([
      client.show(workspaceID, "src/app.ts", "HEAD"),
      client.show(workspaceID, "src/app.ts", "HEAD"),
    ]);
    expect(shownA).toEqual({ content: "export default {};\n", exists: true });
    expect(shownB).toEqual(shownA);
    const staged = await client.request(workspaceID, "stage", {
      commandID: crypto.randomUUID(),
      path: "src/app.ts",
    });
    expect(staged.files[0]?.status).toBe("M ");
    expect(staged.baseFiles).toHaveLength(1);
    expect(
      (
        await client.request(workspaceID, "commit", {
          commandID: crypto.randomUUID(),
          expectedHead: "c".repeat(40),
          message: "Polish SCM",
        })
      ).files,
    ).toHaveLength(0);
    expect(
      (
        await client.request(workspaceID, "branch-create", {
          commandID: crypto.randomUUID(),
          expectedHead: "c".repeat(40),
          targetBranch: "feat/devex",
        })
      ).branch,
    ).toBe("feat/devex");
    await client.request(workspaceID, "push", {
      commandID: crypto.randomUUID(),
      expectedHead: "c".repeat(40),
    });
    expect(paths).toEqual(
      ["show", "stage", "commit", "branch-create", "push"].map((a) => `${gitPrefix}/${a}`),
    );
  });

  test("IDE frame messages bridge active file (@file) and ticket Submit & Verify", () => {
    createRoot((dispose) => {
      try {
        const [store, setStore] = createDesktopWorkspaceStore(undefined);
        const [observedFiles, submittedWorkspaces]: [Array<string | undefined>, string[]] = [
          [],
          [],
        ];
        const ctx = {
          workspaceID,
          selectedWorkspaceID: workspaceID,
          navigation: undefined,
          parsePreview: () => undefined,
          onPreview: () => {},
          onNavigationOutcome: undefined,
          onActiveFile: (id: string, path: string | undefined) => {
            setStore((s) => {
              s.activeIDEFile = path ? { workspaceID: id, path } : undefined;
            });
            observedFiles.push(path);
          },
          onSubmitTicket: (id: string) => submittedWorkspaces.push(id),
          onReady: () => {},
          onWorkspaceSelected: () => {},
        };
        handleEditorFrameMessage(
          { type: "kabiro:active-file", workspaceID, path: "src/pages/index.astro" },
          ctx,
        );
        expect(observedFiles).toEqual(["src/pages/index.astro"]);
        expect(store.activeIDEFile).toEqual({ workspaceID, path: "src/pages/index.astro" });
        handleEditorFrameMessage({ type: "kabiro:submit-ticket", workspaceID }, ctx);
        expect(submittedWorkspaces).toEqual([workspaceID]);
        const parsed = personalCodingPromptInput.parse({
          text: "[Active file: src/pages/index.astro]\nAdd a clean header",
          mode: "build",
        });
        expect(parsed.mode).toBe("build");
        expect(parsed.text).toContain("src/pages/index.astro");
      } finally {
        dispose();
      }
    });
  });
});
