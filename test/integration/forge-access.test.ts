import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chromium } from "@playwright/test";
import { canonicalRequirementContent } from "#domain/requirement";
import { forgeUsername } from "#forge/access";
import { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { createForgeAccessReconciliation } from "../../apps/kabiro/src/platform/access/forge";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { ensureLocalForgeIdentity } from "../../scripts/kabiro/forge-identity";
import { installForgeBrowserLogout } from "../../scripts/kabiro/forge-logout";
import { fixture } from "../fixtures/change-agent-turns";
import {
  seedProjectGraph,
  seedSetupReadinessTask,
  seedUser,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const runCmd = async (args: string[], suppressStderr = false) => {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: suppressStderr ? "ignore" : "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    suppressStderr ? Promise.resolve("") : new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    const detail = err.trim().slice(-500);
    throw new Error(
      `Command ${args.slice(0, 2).join(" ")} failed (exit ${code})${detail ? `: ${detail}` : ""}`,
    );
  }
  return out.trim();
};

test("pinned Forgejo wires local identity and enforces Playwright browser SSO login/logout", async () => {
  const container = `kabiro-owned-access-forge-${crypto.randomUUID()}`;
  const adminID = "01994a7d-0000-7000-8000-000000000001";
  let created = false;
  let wiredKabiro: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const forgePort = listener.port;
  await listener.stop(true);
  const origin = `http://127.0.0.1:${forgePort}`;
  const forgejo = (...args: string[]) =>
    runCmd(["docker", "exec", container, "forgejo", ...args], true);
  const waitHealth = () =>
    eventually(
      () => fetch(`${origin}/api/healthz`).catch(() => undefined),
      (r) => r?.ok === true,
      "Forge unavailable",
      30_000,
    );
  try {
    const env = [
      `FORGEJO__server__ROOT_URL=${origin}/`,
      ..."FORGEJO__security__INSTALL_LOCK=true FORGEJO__database__DB_TYPE=sqlite3 FORGEJO__service__DISABLE_REGISTRATION=true FORGEJO__oauth2_client__ACCOUNT_LINKING=disabled FORGEJO__oauth2_client__ENABLE_AUTO_REGISTRATION=false".split(
        " ",
      ),
    ].flatMap((v) => ["--env", v]);
    await runCmd([
      ..."docker run --detach --name".split(" "),
      container,
      ..."--add-host host.docker.internal:host-gateway --volume /var/lib/gitea --volume /etc/gitea".split(
        " ",
      ),
      ...env,
      "--publish",
      `127.0.0.1:${forgePort}:3000`,
      imagePins.forgejo,
    ]);
    created = true;
    await waitHealth();
    await forgejo(
      "admin",
      "user",
      "create",
      "--username",
      "kabiro-control",
      "--random-password",
      "--email",
      "control@kabiro.invalid",
      "--admin",
      "--must-change-password=false",
    );
    const token = await forgejo(
      "admin",
      "user",
      "generate-access-token",
      "--username",
      "kabiro-control",
      "--token-name",
      "owned",
      "--scopes",
      "all",
      "--raw",
    );

    wiredKabiro = await kabiroProcess({
      KABIRO_FORGEJO_API_URL: `${origin}/api/v1/`,
      KABIRO_FORGEJO_PUBLIC_URL: origin,
      KABIRO_FORGEJO_OWNER: "kabiro-control",
      KABIRO_FORGEJO_ADMIN_TOKEN: token,
    });
    await wiredKabiro.start();
    const wiring = {
      kabiroURL: wiredKabiro.base,
      forgeURL: origin,
      discoveryURL: `http://host.docker.internal:${new URL(wiredKabiro.base).port}/api/auth/.well-known/openid-configuration`,
      email: `owned-${wiredKabiro.id}@kabiro.local`,
      password: "owned-process-password-not-a-secret",
      signingKey: "owned-process-auth-secret-not-a-production-credential",
      execute: (args: string[]) => forgejo(...args),
      installLogout: () =>
        installForgeBrowserLogout({
          kabiroURL: fixtureValue(wiredKabiro, "wiredKabiro").base,
          execute: (args) => runCmd(["docker", "exec", container, ...args]),
          copy: (src, dst) => runCmd(["docker", "cp", src, `${container}:${dst}`]),
        }),
      reload: async () => {
        await runCmd(["docker", "restart", container]);
        await waitHealth();
      },
    };
    const identity = await ensureLocalForgeIdentity(wiring);
    expect(
      await ensureLocalForgeIdentity({ ...wiring, retainedSourceID: identity.sourceID }),
    ).toEqual(identity);

    browser = await chromium.launch({ headless: true });
    const page = await (await browser.newContext()).newPage();
    await page.goto(wiring.kabiroURL);
    await page.evaluate(
      async ({ kabiroURL, email, password }) => {
        const res = await fetch(`${kabiroURL}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        if (!res.ok) throw new Error("Login failed");
      },
      { kabiroURL: wiring.kabiroURL, email: wiring.email, password: wiring.password },
    );
    await page.goto(`${origin}/user/oauth2/Kabiro`);
    await page.waitForURL((u) => u.origin === origin && u.pathname === "/", { timeout: 15_000 });
    expect((await page.locator("body").textContent()) ?? "").toContain(forgeUsername(adminID));
    expect((await page.goto(`${origin}/assets/kabiro-sign-out.html`))?.status()).toBe(200);
    await page.waitForURL(wiring.kabiroURL, { timeout: 10_000 });
    await page.goto(`${origin}/user/login`);
    expect(
      await page.evaluate(
        async () => new URL((await fetch("/user/settings", { redirect: "follow" })).url).pathname,
      ),
    ).toBe("/user/login");
  } finally {
    await browser?.close();
    await wiredKabiro?.dispose();
    if (created) await runCmd(["docker", "rm", "--force", "--volumes", container]);
  }
}, 90_000);

test(
  "branch protection, reconciliation, and Forge origin admission enforce configured Forgejo boundaries",
  () =>
    withTestDb(
      async (database) => {
        const sql = database.client;
        const owned = await fixture(undefined, undefined, database);
        const repo = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
        const [rev, publicURL, slug] = [
          "a".repeat(40),
          "https://git.owned.invalid",
          `public-${owned.projectID}`,
        ];

        await sql`UPDATE kabiro.project SET repository_url=${`${publicURL}/kabiro/${repo}.git`} WHERE id=${owned.projectID}`;
        await sql`INSERT INTO kabiro.installation_setting(key,state,updated_by,payload) VALUES('forge_connection','ready',${owned.userID},${JSON.stringify({ sourceName: "Kabiro", discoveryUrl: "https://example.invalid/oidc", redirectUri: "https://example.invalid/callback", sourceId: 1, intendedBy: owned.userID, observedAt: new Date().toISOString() })}::text::jsonb)`;
        const protections: Array<{ protectedFiles?: string }> = [];
        let [failGrant, loseProtect] = [false, false];
        const access = createForgeAccessReconciliation({
          database,
          owner: "kabiro",
          origin: "http://forge.private.test",
          publicOrigin: publicURL,
          forge: {
            readAccount: async () => undefined,
            ensureAccount: async () => 1,
            removeAlternativeGrants: async () => {},
            repositoryGrant: async () => {
              if (failGrant) throw new Error("grant lost");
            },
            protectBranch: async (i) => {
              protections.push(i);
              if (loseProtect) throw new Error("ack lost");
            },
          },
        });
        await access.protectChange(owned.changeID, ["dev-a", "dev-b"]);
        loseProtect = true;
        await expect(access.protectChange(owned.changeID, ["dev-a"])).rejects.toThrow("ack lost");
        loseProtect = false;
        await access.reconcile(owned.userID);
        expect(protections.at(-1)?.protectedFiles).toBe(
          ".forgejo/workflows/kabiro-verification.yml",
        );
        failGrant = true;
        await expect(access.reconcile(owned.userID)).rejects.toThrow("grant lost");
        failGrant = false;
        await sql`UPDATE kabiro.project SET repository_url=${`${publicURL}/other/${repo}.git`} WHERE id=${owned.projectID}`;
        await expect(access.reconcile(owned.userID)).rejects.toThrow("recorded forge identity");

        const mockForge = {
          getDefaultBranch: async () => ({ name: "main", headSha: rev }),
          getBranch: async (_r: unknown, name: string) => ({ name, headSha: rev }),
          ensureBranch: async (_r: unknown, name: string) => ({ name, headSha: rev }),
        } as unknown as ReturnType<typeof createForgejoClient>;
        await withMockHttpServer(
          (req) => {
            const p = new URL(req.url).pathname;
            if (p === `/api/v1/repos/owned/${slug}` || p === "/api/v1/repos/owned/app")
              return Response.json({
                name: p.endsWith("/app") ? "app" : slug,
                owner: { login: "owned" },
                default_branch: "main",
              });
            if (p.endsWith("/branches/main"))
              return Response.json({ name: "main", commit: { id: rev } });
            return Response.json({
              encoding: "base64",
              sha: "b".repeat(40),
              content: Buffer.from(
                '{"version":1,"primaryApp":"web","apps":[{"id":"web","label":"Site","command":["node","s.mjs"],"port":4300,"healthPath":"/"}]}',
              ).toString("base64"),
            });
          },
          ({ url: forgeOrigin }) =>
            withEnv(
              {
                KABIRO_FORGEJO_API_URL: `${forgeOrigin}/api/v1/`,
                KABIRO_FORGEJO_PUBLIC_URL: publicURL,
                KABIRO_FORGEJO_TOKEN: "tok",
                KABIRO_FORGEJO_OWNER: "owned",
              },
              async () => {
                const changes = createChangeController(
                  database,
                  {
                    stop: async () => {
                      throw Error("no");
                    },
                  },
                  undefined,
                  undefined,
                  mockForge,
                );
                const content = canonicalRequirementContent({
                  summary: "Origin",
                  acceptanceCriteria: ["Exact"],
                  nonGoals: [],
                });
                const digest = createHash("sha256").update(content).digest("hex");
                for (const [repoUrl, allowed] of [
                  [`${publicURL}/owned/repo.git`, true],
                  ["https://foreign.invalid/owned/repo.git", false],
                ] as const) {
                  const [pid, tid, rid] = [uid(), uid(), uid()];
                  await seedProjectGraph(sql, {
                    existingUserId: owned.userID,
                    projectId: pid,
                    projectSlug: `p-${pid}`,
                    projectName: "P",
                    repositoryUrl: repoUrl,
                    membership: { role: "developer", manageProject: false },
                    ticket: { id: tid, title: "T" },
                  });
                  await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by) VALUES(${rid},${tid},'requirement',1,${content},${digest},${owned.userID})`;
                  await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${rid},requirement_approved_by=${owned.userID},requirement_approved_at=now() WHERE id=${tid}`;
                  const adm = { commandID: uid(), revisionID: rid, admitBuild: async () => {} };
                  if (allowed) {
                    const ch = await changes.start(tid, owned.userID, adm);
                    if (!ch) throw Error("Not admitted");
                    await eventually(
                      () => changes.get(ch.id),
                      (c) => c?.state === "active",
                      "Not active",
                    );
                  } else await expect(changes.start(tid, owned.userID, adm)).rejects.toThrow();
                }

                const previewProjectID = uid();
                await seedProjectGraph(sql, {
                  existingUserId: owned.userID,
                  projectId: previewProjectID,
                  projectSlug: `preview-${previewProjectID}`,
                  projectName: "Preview",
                  repositoryUrl: `${publicURL}/owned/app.git`,
                  membership: { role: "product-contributor", manageProject: false },
                });
                await seedSetupReadinessTask(
                  sql,
                  previewProjectID,
                  owned.userID,
                  "configuration",
                  "ready",
                );
                const previews = createProjectAppPreviews(database, () => {
                  throw Error("no");
                });
                expect((await previews(previewProjectID, owned.userID))[0]).toMatchObject({
                  channel: "app",
                  port: 4300,
                  state: "not-started",
                });
                await sql`UPDATE kabiro.project SET repository_url='https://foreign.invalid/owned/app.git' WHERE id=${previewProjectID}`;
                await expect(previews(previewProjectID, owned.userID)).rejects.toThrow(
                  "configured Kabiro Forgejo",
                );

                const admin = await seedUser(sql, {
                  name: "Admin",
                  email: `${uid()}@kabiro.invalid`,
                  admin: true,
                });
                const projects = createProjectService({
                  database,
                  localRepositoryOrigin: forgeOrigin,
                  publicRepositoryOrigin: publicURL,
                  forgeOwner: "owned",
                  readDefaultBranch: async (r) =>
                    (
                      await createForgejoClient({
                        apiURL: `${forgeOrigin}/api/v1/`,
                        token: "tok",
                      }).getDefaultBranch(r)
                    ).name,
                  onRegistered: async () => {},
                });
                const reg = {
                  name: "Public",
                  slug,
                  repositoryUrl: `${publicURL}/owned/${slug}.git`,
                  defaultBranch: "main",
                  actorTemplatePath: ".kabiro/actor-template.json",
                };
                await expect(projects.register(owned.userID, reg)).rejects.toMatchObject({
                  code: "forbidden",
                });
                expect(await projects.register(admin, reg)).toMatchObject({
                  repositoryUrl: reg.repositoryUrl,
                });
                await expect(
                  projects.register(admin, {
                    ...reg,
                    slug: `f-${owned.projectID}`,
                    repositoryUrl: "https://foreign.invalid/owned/x.git",
                  }),
                ).rejects.toMatchObject({ code: "invalid" });
              },
            ),
        );
      },
      { endTimeout: 0 },
    ),
  60_000,
);
