import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalRequirementContent } from "#domain/requirement/requirement";
import type { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

test("Change admission accepts the configured public Forge behind a private API and rejects foreign repository identities before Forge writes", async () => {
  const proc = await kabiroProcess();
  const database = proc.connect();
  const sql = database.client;
  const configuration = {
    KABIRO_FORGEJO_API_URL: "http://forge-control.native.test:3000/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
    KABIRO_FORGEJO_TOKEN: "owned-no-external-forge-token",
    KABIRO_FORGEJO_OWNER: "owned",
  };
  const previous = new Map(Object.keys(configuration).map((k) => [k, process.env[k]]));
  const userID = uid();
  const sha = "a".repeat(40);
  let forgeCalls = 0;
  const forge = {
    getDefaultBranch: async () => {
      forgeCalls++;
      return { name: "main", headSha: sha };
    },
    getBranch: async (_repo: unknown, name: string) => {
      forgeCalls++;
      return { name, headSha: sha };
    },
    ensureBranch: async (repo: { owner: string; name: string }, name: string) => {
      forgeCalls++;
      expect(repo).toEqual({ owner: "owned", name: "repo" });
      return { name, headSha: sha };
    },
  } as unknown as ReturnType<typeof createForgejoClient>;
  try {
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${userID},'Native origin fixture',${`${userID}@kabiro.invalid`})`;
    Object.assign(process.env, configuration);
    const changes = createChangeController(
      database,
      {
        stop: async () => {
          throw Error("Origin admission cannot stop compute");
        },
      },
      undefined,
      undefined,
      forge,
    );
    process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://foreign.native.test";
    const content = canonicalRequirementContent({
      summary: "Verify configured Forge origin admission",
      acceptanceCriteria: ["Only the installation's exact Forge identities are admitted"],
      nonGoals: [],
    });
    const digest = createHash("sha256").update(content).digest("hex");
    for (const [repositoryURL, allowed] of [
      ["https://git.native.test/owned/repo.git", true],
      ["http://forge-control.native.test:3000/owned/repo.git", true],
      ["https://foreign.native.test/owned/repo.git", false],
      ["https://git.native.test.foreign.test/owned/repo.git", false],
      ["http://git.native.test/owned/repo.git", false],
      ["https://git.native.test:8443/owned/repo.git", false],
      ["https://user:owned@git.native.test/owned/repo.git", false],
      ["https://git.native.test/prefix/owned/repo.git", false],
      ["https://git.native.test/owned/repo%2Fforeign.git", false],
      ["https://git.native.test/owned/repo.git?source=other", false],
      ["https://git.native.test/owned/repo.git#source", false],
      ["https://git.native.test/foreign/repo.git", false],
    ] as const) {
      const [projectID, ticketID, revisionID] = [uid(), uid(), uid()];
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectID},${`forge-origin-${projectID}`},'Origin fixture',${repositoryURL},'main','.kabiro/actor-template.json',${userID})`;
        await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${userID},'developer',${userID})`;
        await tx`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${ticketID},${projectID},'Origin fixture',${userID})`;
        await tx`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
          VALUES(${revisionID},${ticketID},1,${content},${digest},${userID})`;
        await tx`UPDATE kabiro.ticket
          SET requirement_approval_id=${uid()},approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now()
          WHERE id=${ticketID}`;
      });
      const before = forgeCalls;
      const admission = { commandID: uid(), revisionID, admitBuild: async () => {} };
      if (allowed) {
        const change = await changes.start(ticketID, userID, admission);
        if (!change) throw Error("Configured Forge origin was not admitted");
        await eventually(
          () => changes.get(change.id),
          (current) => current?.state === "active",
          "Origin fixture branch reconciliation did not finish",
        );
        expect(forgeCalls).toBeGreaterThan(before);
      } else {
        await expect(changes.start(ticketID, userID, admission)).rejects.toThrow();
        expect(forgeCalls).toBe(before);
        expect(await sql`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`).toHaveLength(0);
      }
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await sql.end({ timeout: 1 });
    await proc.dispose();
  }
}, 60_000);
