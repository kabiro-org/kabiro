import { expect, test } from "bun:test";
import {
  requestedWorkspace,
  selectedWorkspaceLocation,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/factory-workspace-location";
import URI from "../../deploy/theia-ide/node_modules/@theia/core/lib/common/uri";

test("Workspace switching restores the selected identity instead of the original query", () => {
  const selected = selectedWorkspaceLocation(
    "https://kabiro.example/ide/?workspace=workspace-a",
    new URI("factory-workspace://workspace-b/"),
  );
  expect(requestedWorkspace(selected)).toBe("workspace-b");
  expect(new URL(selected).searchParams.get("workspace")).toBe("workspace-b");
  expect(new URL(selected).pathname).toBe("/ide/");
  expect(
    requestedWorkspace(
      "https://kabiro.example/ide/?workspace=workspace-a#factory-workspace://workspace-b/",
    ),
  ).toBe("workspace-b");
  expect(() =>
    selectedWorkspaceLocation(selected, new URI("factory-workspace://workspace-a/app.ts")),
  ).toThrow();
});
