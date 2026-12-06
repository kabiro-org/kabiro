import { expect, test } from "bun:test";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/workspace/workspace";
import { deriveWorkspaceID } from "./client";

test("deriveWorkspaceID matches domain SHA-256 personal and ticket workspace identities byte-for-byte", async () => {
  const projectID = "11111111-2222-3333-4444-555555555555";
  const userID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
  const changeID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";

  expect(await deriveWorkspaceID("personal", `${projectID}:${userID}`)).toBe(
    personalWorkspaceIdentity(projectID, userID).workspaceID,
  );
  expect(await deriveWorkspaceID("ticket", changeID)).toBe(
    ticketWorkspaceIdentity(changeID).workspaceID,
  );
});
