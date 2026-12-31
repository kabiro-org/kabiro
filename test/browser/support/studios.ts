import { expect, type Page } from "@playwright/test";
import type { createDatabase } from "#db/client";
import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project";
import { forgeRepositoryFromURL } from "#forge/repository";
import { mockKabiroRpc } from "../../fixtures/rpc";

/**
 * Stub only RPCs backed by external services unavailable in the owned browser host:
 * - `environments.get/save`: requires OpenBao (`KABIRO_OPENBAO_URL` is unset).
 * - `releases.publish`: calls Forgejo `GET /api/v1/repos/:owner/:name` + tag release API
 *   not implemented by `localForge`. `releases.view` and Usage run live against Postgres + Forge.
 */
export async function installDevExExternalStubs(page: Page, projectID: string) {
  let envVersion = 0;
  let savedEnvVars: EnvironmentSettingsView["variables"] = [];
  const envWrites: EnvironmentWrite[] = [];
  const releaseWrites: Array<{ version: string; commitSHA: string; notes: string }> = [];

  const envView = (scope: EnvironmentSettingsView["environment"]) => ({
    environment: scope,
    version: envVersion,
    canManage: true,
    storeConfigured: true,
    variables: savedEnvVars,
  });

  await mockKabiroRpc(page, {
    environments: {
      get: async (targetProjectID, _actor, scope) => {
        expect(targetProjectID).toBe(projectID);
        return envView(scope);
      },
      save: async (targetProjectID, _actor, scope, input) => {
        expect(targetProjectID).toBe(projectID);
        envWrites.push(input);
        savedEnvVars = input.variables.map(({ value: _value, ...meta }) => meta);
        envVersion += 1;
        return envView(scope);
      },
    },
    releases: {
      publish: async (_actor, targetProjectID, input) => {
        expect(targetProjectID).toBe(projectID);
        releaseWrites.push({
          version: input.version,
          commitSHA: input.commitSHA,
          notes: input.notes,
        });
        return { id: crypto.randomUUID() };
      },
    },
  });

  return { envWrites, releaseWrites };
}

/**
 * Resolve the live local Forge `main` HEAD SHA and seed a healthy Staging workspace,
 * delivered ticket, and prior published 1.0.0 release so `releases.view` executes
 * against real Postgres + local Forge.
 */
export async function seedReleaseCandidate(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  userID: string,
  repositoryURL: string,
) {
  const { owner, name } = forgeRepositoryFromURL(repositoryURL);
  const origin = new URL(repositoryURL).origin;
  const res = await fetch(`${origin}/api/v1/repos/${owner}/${name}/branches/main`);
  if (!res.ok) throw new Error(`Failed to resolve local Forge main HEAD (${res.status})`);
  const { commit } = (await res.json()) as { commit: { id: string } };
  const candidateSHA = commit.id;

  const stagingID = crypto.randomUUID();
  const ticketID = crypto.randomUUID();
  const priorReleaseID = crypto.randomUUID();
  const sql = database.client;

  await sql`
    INSERT INTO kabiro.workspace (
      id, project_id, kind, branch, revision, atespace, actor_name, created_by
    ) VALUES (
      ${stagingID}, ${projectID}, 'staging', 'main', ${candidateSHA},
      'owned', ${`staging-${stagingID.slice(0, 8)}`}, ${userID}
    )`;
  await sql`
    UPDATE kabiro.project SET staging_workspace_id = ${stagingID} WHERE id = ${projectID}`;
  await sql`
    INSERT INTO kabiro.ticket (
      id, project_id, title, description, state, branch_name, merge_sha, delivered_at, created_by
    ) VALUES (
      ${ticketID}, ${projectID}, 'Delivered release candidate', 'Ready for 1.1.0.', 'done',
      'kabiro/release-candidate', ${candidateSHA}, now(), ${userID}
    )`;
  const provenanceBundle = {
    schemaVersion: "kabiro.provenance-bundle/v1",
    exportedAt: new Date().toISOString(),
    release: {
      id: priorReleaseID,
      version: "1.0.0",
      commitSha: "0".repeat(40),
      notes: "Initial release.",
      publishedAt: new Date(Date.now() - 3_600_000).toISOString(),
    },
    deliveries: [],
  };
  await sql`
    INSERT INTO kabiro.project_release (
      id, project_id, version, commit_sha, notes, state, created_by, published_at, provenance_bundle
    ) VALUES (
      ${priorReleaseID}, ${projectID}, '1.0.0', ${"0".repeat(40)}, 'Initial release.',
      'published', ${userID}, now() - interval '1 hour', ${sql.json(provenanceBundle)}
    )`;

  return candidateSHA;
}
