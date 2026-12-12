import { expect, test } from "bun:test";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createPersonalGit,
  personalGitRepository,
} from "../../apps/kabiro/src/coding/workspace/personal-git";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

test("personal Git proxies status, diff, commit, remote sync, and enforces authority", async () => {
  const previousInternalURL = process.env["KABIRO_INTERNAL_URL"];
  process.env["KABIRO_INTERNAL_URL"] = "http://kabiro-internal.release.svc:3000";
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const workspaceID = personalWorkspaceIdentity(owned.projectID, owned.userID).workspaceID;
    const head = "a".repeat(40);
    const next = "b".repeat(40);
    await database.client`
      INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceID},${owned.projectID},'personal',${owned.userID},'main',${head},${owned.userID})`;
    const attemptID = await recordUncreatedWorkspaceAttempt(database, {
      workspaceID,
      generation: 1,
      createdBy: owned.userID,
      parentHash: "c".repeat(64),
      childHash: "d".repeat(64),
      connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
    });

    let mode: "ok" | "rejected" | "stopped" | "revoked" = "ok";
    let sends = 0;
    let remoteHead = head;
    const hub: Pick<RuntimeHub, "connected" | "parentOperation"> = {
      connected: (id) => id === attemptID || id === owned.attemptID,
      async parentOperation(id, operation, beforeSend) {
        expect(id).toBe(attemptID);
        const input = JSON.parse(String(operation["data"])) as {
          action: string;
          repository?: string;
        };
        if (mode === "revoked") {
          await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        }
        if (mode === "stopped") {
          await database.client`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${attemptID}`;
        }
        await beforeSend?.(() => {
          sends++;
        });
        if (input.action === "fetch" || input.action === "push") {
          const callback = new URL(input.repository ?? "");
          expect(callback.pathname).toStartWith(`/internal/personal-git/${operation.operationId}/`);
          expect(await personalGitRepository(database, operation.operationId)).toEqual({
            repository: "https://owned-build.kabiro.invalid/owned/owned-build.git",
            allowPush: input.action === "push",
          });
        }
        if (mode === "rejected")
          throw new RuntimeParentOperationError("workspace-git", "Commit changes first");
        if (input.action === "diff") return { data: JSON.stringify({ diff: "+hello\n" }) };
        if (input.action === "commit") remoteHead = next;
        return { data: JSON.stringify({ head: remoteHead, branch: "main", files: [] }) };
      },
    };

    const git = createPersonalGit(database, hub);

    // Unauthorized and non-owner access rejected
    await expect(git.read(workspaceID, crypto.randomUUID())).rejects.toThrow(
      "Account access is disabled",
    );
    const peer = crypto.randomUUID();
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${peer},'Peer',${`${peer}@kabiro.invalid`})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${peer},'developer',${owned.userID})`;
    await expect(git.read(workspaceID, peer)).rejects.toThrow("Workspace not found");

    // Ticket workspace forbids remote sync / branch actions
    const ticketWs = fixtureValue(
      (
        await database.client<
          { id: string }[]
        >`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`
      )[0],
      "ticket workspace",
    ).id;
    await expect(
      git.mutate(ticketWs, owned.userID, "fetch", {
        commandID: crypto.randomUUID(),
        expectedHead: head,
      }),
    ).rejects.toThrow("personal Workspaces");

    // Status, diff, commit, fetch/push + callback cleanup
    expect(await git.read(workspaceID, owned.userID)).toEqual({
      head,
      branch: "main",
      defaultBranch: "main",
      workspaceKind: "personal",
      files: [],
    });
    expect(await git.diff(workspaceID, owned.userID, "README.md")).toEqual({ diff: "+hello\n" });

    const committed = await git.mutate(workspaceID, owned.userID, "commit", {
      commandID: crypto.randomUUID(),
      expectedHead: head,
      message: "Personal work",
    });
    expect(committed.head).toBe(next);

    const fetchID = crypto.randomUUID();
    await git.mutate(workspaceID, owned.userID, "fetch", {
      commandID: fetchID,
      expectedHead: next,
    });
    expect(await personalGitRepository(database, fetchID)).toBeNull();

    // Connector rejection maps to conflict
    mode = "rejected";
    await expect(
      git.mutate(workspaceID, owned.userID, "pull", {
        commandID: crypto.randomUUID(),
        expectedHead: next,
      }),
    ).rejects.toThrow("Commit changes first");

    // Revoked membership and stopped attempt block dispatch before send
    mode = "revoked";
    const beforeRevoked = sends;
    await expect(
      git.mutate(workspaceID, owned.userID, "fetch", {
        commandID: crypto.randomUUID(),
        expectedHead: next,
      }),
    ).rejects.toThrow("Developer access required");
    expect(sends).toBe(beforeRevoked);

    await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    mode = "stopped";
    const beforeStopped = sends;
    await expect(
      git.mutate(workspaceID, owned.userID, "fetch", {
        commandID: crypto.randomUUID(),
        expectedHead: next,
      }),
    ).rejects.toThrow("Workspace execution changed");
    expect(sends).toBe(beforeStopped);
  } finally {
    await database.client.end({ timeout: 2 });
    await processFixture.dispose();
    if (previousInternalURL === undefined) delete process.env["KABIRO_INTERNAL_URL"];
    else process.env["KABIRO_INTERNAL_URL"] = previousInternalURL;
  }
}, 30_000);
