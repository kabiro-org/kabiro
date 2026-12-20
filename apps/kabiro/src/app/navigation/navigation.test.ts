import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";
import { createWorkspaceState } from "../../coding/workspace/state";
import { isUuid, parseProjectIDFromPath, settingsSearchSchema, systemSearchSchema } from "./params";

describe("navigation params, search schemas, and workspace tab state", () => {
  const projectID = "00000000-0000-4000-8000-000000000001";
  const ticketID = "00000000-0000-4000-8000-000000000002";

  test.each([
    [projectID, true],
    ["not-a-uuid", false],
    ["", false],
    [undefined, false],
  ] as const)("isUuid(%o) -> %s", (input, expected) => {
    expect(isUuid(input)).toBe(expected);
  });

  test.each([
    [`/projects/${projectID}`, true, projectID],
    [`/projects/${projectID}/tickets/${ticketID}`, true, projectID],
    ["/projects/not-a-uuid", true, undefined],
    ["/projects/not-a-uuid", false, "not-a-uuid"],
    ["/projects/%E0%A4%A", false, undefined],
    ["/settings", true, undefined],
  ] as const)("parseProjectIDFromPath(%s, %s) -> %o", (path, requireUuid, expected) => {
    expect(parseProjectIDFromPath(path, requireUuid)).toBe(expected);
  });

  test("validates system and settings route search params with safe fallback", () => {
    expect(systemSearchSchema.parse({ tab: "signals" })).toEqual({ tab: "signals" });
    expect(systemSearchSchema.parse({ tab: "invalid" })).toEqual({ tab: undefined });
    expect(settingsSearchSchema.parse({ scope: "project", category: "monitoring" })).toEqual({
      scope: "project",
      category: "monitoring",
    });
    expect(settingsSearchSchema.parse({ scope: "bogus", category: "nope" })).toEqual({
      scope: undefined,
      category: undefined,
    });
  });

  test("createWorkspaceState retains per-project tabs and drafts across project switches", () => {
    createRoot((dispose) => {
      const [project, setProject] = createSignal(projectID);
      const workspaces = createWorkspaceState(project);
      const draft = { id: "draft", view: "ticket-draft" as const, label: "Keep my writing" };
      workspaces.open(draft);
      flush();
      workspaces.open({ id: "ticket", view: "ticket", label: "Shared Ticket", ticketID });
      flush();
      setProject("another-project");
      flush();
      expect(workspaces.tabs().length).toBe(0);
      workspaces.open({ id: "wiki", view: "knowledge", label: "Wiki" });
      flush();
      setProject(projectID);
      flush();
      expect(workspaces.tabs().map((tab) => tab.id)).toEqual(["draft", "ticket"]);
      workspaces.close("ticket");
      flush();
      expect(workspaces.current()?.activeTabID).toBe(draft.id);
      expect(workspaces.tabs()[0]?.label).toBe("Keep my writing");
      workspaces.close("does-not-exist");
      expect(workspaces.tabs().length).toBe(1);
      setProject("another-project");
      flush();
      expect(workspaces.tabs()[0]?.id).toBe("wiki");
      dispose();
    });
  });
});
