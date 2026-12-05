import { expect, test } from "bun:test";
import {
  requestedWorkspace,
  selectedWorkspaceLocation,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-workspace-location";
import URI from "../../deploy/theia-ide/node_modules/@theia/core/lib/common/uri";

test("Workspace switching restores the selected identity instead of the original query", () => {
  const selected = selectedWorkspaceLocation(
    "https://kabiro.example/ide/?workspace=workspace-a",
    new URI("kabiro-workspace://workspace-b/"),
  );
  expect(requestedWorkspace(selected)).toBe("workspace-b");
  expect(new URL(selected).searchParams.get("workspace")).toBe("workspace-b");
  expect(new URL(selected).pathname).toBe("/ide/");
  expect(
    requestedWorkspace(
      "https://kabiro.example/ide/?workspace=workspace-a#kabiro-workspace://workspace-b/",
    ),
  ).toBe("workspace-b");
  expect(() =>
    selectedWorkspaceLocation(selected, new URI("kabiro-workspace://workspace-a/app.ts")),
  ).toThrow();
});
