import { and, desc, eq, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import type { RuntimeHub } from "../runtime/transport-api";
import { createPersonalGit } from "./personal-git";

export type PersonalWorkspaceOverlay = {
  workspaceID: string;
  dirtyPaths: string[];
  files: Array<{ path: string; content: string }>;
};

/**
 * Reads live uncommitted files matching `shouldInclude` from the Developer's
 * already-connected Personal Workspace without waking sleeping compute.
 * Enables instant Workspace overlay on System Studio & Agents Studio.
 */
export async function readPersonalWorkspaceOverlay(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest">,
  userID: string,
  projectID: string,
  shouldInclude: (path: string) => boolean,
): Promise<PersonalWorkspaceOverlay | null> {
  const [ws] = await database.db
    .select({
      workspaceID: developmentWorkspace.id,
      attemptID: runtimeAttempt.id,
    })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    )
    .where(
      and(
        eq(developmentWorkspace.projectId, projectID),
        eq(developmentWorkspace.kind, "personal"),
        eq(developmentWorkspace.ownerUserId, userID),
      ),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);

  if (!ws || !hub.connected(ws.attemptID)) return null;

  try {
    const git = createPersonalGit(database, hub);
    const status = await git.read(ws.workspaceID, userID);
    const statusFiles = "files" in status ? status.files : [];
    const dirtyPaths = statusFiles.map((c) => c.path);
    const candidatePaths = new Set<string>(
      statusFiles
        .filter((c) => !c.status.includes("D") && shouldInclude(c.path))
        .map((c) => c.path),
    );
    // Also check primary infra entrypoint when Developer is working on a branch with commits ahead
    const hasBranchCommits = "commits" in status && (status.commits?.length ?? 0) > 0;
    if (hasBranchCommits && shouldInclude("infra/index.ts")) {
      candidatePaths.add("infra/index.ts");
    }

    const files: Array<{ path: string; content: string }> = [];
    for (const relPath of [...candidatePaths].slice(0, 30)) {
      try {
        const raw = await hub.childRequest(
          ws.attemptID,
          {
            operationId: crypto.randomUUID(),
            action: "file-read",
            data: JSON.stringify({
              workspaceID: ws.workspaceID,
              path: `project/${relPath}`,
              offset: 0,
              limit: 16_384,
            }),
          },
          async (send) => {
            send();
          },
        );
        const parsed = JSON.parse(raw ?? "null") as { content?: string } | null;
        if (typeof parsed?.content === "string") {
          const decoded = Buffer.from(parsed.content, "base64").toString("utf8");
          if (decoded.length > 0) files.push({ path: relPath, content: decoded });
        }
      } catch {
        /* Skip unreadable or binary workspace files */
      }
    }

    return { workspaceID: ws.workspaceID, dirtyPaths, files };
  } catch {
    return null;
  }
}
