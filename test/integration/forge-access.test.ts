import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { z } from "zod";
import { canonicalRequirementContent } from "#domain/requirement";
import { createForgejoAccess, forgeUsername } from "#forge/access";
import { createForgejoClient } from "#forge/forge";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { createForgeAccessReconciliation } from "../../apps/kabiro/src/platform/access/forge";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import { ensureLocalForgeIdentity } from "../../scripts/kabiro/forge-identity";
import { installForgeBrowserLogout } from "../../scripts/kabiro/forge-logout";
import { fixture } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeStubReconciliation(
  database: Parameters<typeof createForgeAccessReconciliation>[0]["database"],
  forgeOverrides: Partial<Parameters<typeof createForgeAccessReconciliation>[0]["forge"]>,
  opts: { owner?: string; origin?: string; publicOrigin?: string } = {},
) {
  return createForgeAccessReconciliation({
    database,
    owner: opts.owner ?? "kabiro",
    origin: opts.origin ?? "https://example.invalid",
    publicOrigin: opts.publicOrigin ?? opts.origin ?? "https://example.invalid",
    forge: {
      readAccount: async () => undefined,
      ensureAccount: async () => 1,
      removeAlternativeGrants: async () => {},
      repositoryGrant: async () => {},
      protectBranch: async () => {},
      ...forgeOverrides,
    },
  });
}

async function seedForgeConnection(
  sql: SqlExecutor,
  userID: string,
  opts: { discoveryUrl?: string; redirectUri?: string; sourceId?: number } = {},
) {
  await sql`INSERT INTO kabiro.installation_setting(key,state,updated_by,payload)
    VALUES('forge_connection','ready',${userID},
      ${JSON.stringify({
        sourceName: "Kabiro",
        discoveryUrl: opts.discoveryUrl ?? "https://example.invalid/oidc",
        redirectUri: opts.redirectUri ?? "https://example.invalid/callback",
        sourceId: opts.sourceId ?? 1,
        intendedBy: userID,
        observedAt: new Date().toISOString(),
      })}::jsonb)`;
}

async function withHostFixture<T>(
  fn: (
    owned: Awaited<ReturnType<typeof fixture>>,
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>,
  ) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect(1);
    try {
      const owned = await fixture(undefined, undefined, database);
      return await fn(owned, database);
    } finally {
      await database.client.end({ timeout: 2 });
    }
  });
}

describe("Pinned Forgejo access and branch writers", () => {
  test("pinned Forgejo recovers passwordless identity creation and confirms private grants and exact branch writers", async () => {
    const id = crypto.randomUUID();
    const container = `kabiro-owned-access-forge-${id}`;
    let created = false;
    let discovery: ReturnType<typeof Bun.serve> | undefined;
    const proc = await kabiroProcess();
    const database = proc.connect();
    let wiredKabiro: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let checkout: string | undefined;
    let helperListener: ReturnType<typeof Bun.serve> | undefined;
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    const forgePort = listener.port;
    await listener.stop(true);
    const origin = `http://127.0.0.1:${forgePort}`;
    async function command(args: string[]) {
      const child = Bun.spawn(args, { stdout: "pipe", stderr: "ignore" });
      const output = await new Response(child.stdout).text();
      if ((await child.exited) !== 0)
        throw new Error(`Owned Forge operation ${args[0]} failed. Sensitive output suppressed.`);
      return output.trim();
    }
    try {
      const forgejo = (...args: string[]) =>
        command(["docker", "exec", container, "forgejo", ...args]);
      await command([
        "docker",
        "run",
        "--detach",
        "--name",
        container,
        "--label",
        `kabiro.owned-access=${id}`,
        "--add-host",
        "host.docker.internal:host-gateway",
        "--volume",
        "/var/lib/gitea",
        "--volume",
        "/etc/gitea",
        "--env",
        "FORGEJO__security__INSTALL_LOCK=true",
        "--env",
        "FORGEJO__database__DB_TYPE=sqlite3",
        "--env",
        "FORGEJO__service__DISABLE_REGISTRATION=true",
        "--env",
        `FORGEJO__server__ROOT_URL=${origin}/`,
        "--env",
        "FORGEJO__oauth2_client__ACCOUNT_LINKING=disabled",
        "--env",
        "FORGEJO__oauth2_client__ENABLE_AUTO_REGISTRATION=false",
        "--env",
        "FORGEJO__oauth2__DEFAULT_APPLICATIONS=git-credential-oauth",
        "--publish",
        `127.0.0.1:${forgePort}:3000`,
        "codeberg.org/forgejo/forgejo:17.0.0-rootless@sha256:6554520f7574602100b7d6620c6ac5b18cec30325f823777497eac36234f5cf8",
      ]);
      created = true;
      await eventually(
        () => fetch(`${origin}/api/healthz`).catch(() => undefined),
        (r) => r?.ok === true,
        "Owned Forge unavailable",
        30_000,
      );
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
        "owned-access",
        "--scopes",
        "all",
        "--raw",
      );
      discovery = Bun.serve({
        hostname: "0.0.0.0",
        port: 0,
        fetch(request) {
          const root = `http://host.docker.internal:${discovery?.port}`;
          return Response.json(
            new URL(request.url).pathname.endsWith("jwks")
              ? { keys: [] }
              : {
                  issuer: root,
                  authorization_endpoint: `${root}/authorize`,
                  token_endpoint: `${root}/token`,
                  jwks_uri: `${root}/jwks`,
                  userinfo_endpoint: `${root}/userinfo`,
                  response_types_supported: ["code"],
                  subject_types_supported: ["public"],
                  id_token_signing_alg_values_supported: ["RS256"],
                },
          );
        },
      });
      await forgejo(
        "admin",
        "auth",
        "add-oauth",
        "--name",
        "Kabiro",
        "--provider",
        "openidConnect",
        "--key",
        "kabiro-forgejo",
        "--secret",
        "owned-test-only-client-secret",
        "--auto-discover-url",
        `http://host.docker.internal:${discovery.port}/.well-known/openid-configuration`,
      );
      const listing = await forgejo("admin", "auth", "list");
      const sourceID = Number(
        listing
          .split("\n")
          .find((line) => line.includes("Kabiro"))
          ?.trim()
          .split(/\s+/)[0],
      );
      expect(sourceID).toBeGreaterThan(0);
      const apiURL = `${origin}/api/v1/`;
      let lost = false;
      const access = createForgejoAccess({
        apiURL,
        token,
        async fetch(input, init) {
          const result = await fetch(input, init);
          if (
            !lost &&
            init?.method === "POST" &&
            String(input).endsWith("admin/users") &&
            result.ok
          ) {
            lost = true;
            await result.body?.cancel();
            throw new DOMException("Owned lost account response", "AbortError");
          }
          return result;
        },
      });
      const input = {
        userID: id,
        sourceID,
        email: `${id}@kabiro.invalid`,
        name: "Owned developer",
        enabled: true,
      };
      const accountID = await access.ensureAccount(input);
      expect(lost).toBe(true);
      expect(accountID).toBeGreaterThan(0);
      expect(await access.ensureAccount(input)).toBe(accountID);
      await expect(access.ensureAccount({ ...input, sourceID: sourceID + 1 })).rejects.toThrow(
        "identity differs",
      );
      const forge = createForgejoClient({ apiURL, token });
      const repository = { owner: "kabiro-control", name: "owned-product" };
      await forge.createSetupRepository({ repository, setupID: id });
      await forge.createSetupFiles({
        repository,
        setupID: id,
        branch: "main",
        files: [{ path: "README.md", content: "# Owned product\n" }],
      });
      const foreign = { owner: repository.owner, name: "owned-unregistered" };
      await forge.createSetupRepository({ repository: foreign, setupID: crypto.randomUUID() });
      await access.repositoryGrant(foreign.owner, foreign.name, id, true);
      await access.removeAlternativeGrants(id);
      // A separate native collaborator grant cannot bypass Kabiro Project membership.
      await access.repositoryGrant(foreign.owner, foreign.name, id, false);
      await seedProjectGraph(database.client, {
        userId: id,
        userName: "Owned developer",
        email: input.email,
        projectId: id,
        projectSlug: repository.name,
        projectName: "Owned product",
        repositoryUrl: `${origin}/${repository.owner}/${repository.name}`,
        membership: { role: "developer", manageProject: false },
      });
      await seedForgeConnection(database.client, id, {
        discoveryUrl: `http://host.docker.internal:${discovery.port}/.well-known/openid-configuration`,
        redirectUri: `${origin}/user/oauth2/Kabiro/callback`,
        sourceId: sourceID,
      });
      const reconcile = createForgeAccessReconciliation({
        database,
        forge: access,
        owner: repository.owner,
        origin,
        publicOrigin: origin,
      });
      await reconcile.reconcile(id);
      // Both clone URL spellings identify the same exact Kabiro-owned repository.
      await database.client`UPDATE kabiro.project SET repository_url=${`${origin}/${repository.owner}/${repository.name}.git`} WHERE id=${id}`;
      await reconcile.reconcile(id);
      expect(await access.readAccount(forgeUsername(id))).toMatchObject({
        active: true,
        prohibit_login: false,
        is_admin: false,
      });
      await access.repositoryGrant(repository.owner, repository.name, id, true);
      await access.protectBranch({
        ...repository,
        repository: repository.name,
        branch: "main",
        writers: [],
        merger: repository.owner,
      });
      const branch = "kabiro/owned-change";
      await forge.ensureBranch(
        repository,
        branch,
        (await forge.getDefaultBranch(repository)).headSha,
      );
      await access.protectBranch({
        owner: repository.owner,
        repository: repository.name,
        branch,
        writers: [forgeUsername(id)],
        merger: repository.owner,
      });
      await access.protectBranch({
        owner: repository.owner,
        repository: repository.name,
        branch,
        writers: [],
        merger: repository.owner,
      });
      await access.removeAlternativeGrants(id);
      await access.repositoryGrant(repository.owner, repository.name, id, false);
      await access.ensureAccount({ ...input, enabled: false });
      expect(await access.readAccount(forgeUsername(id))).toMatchObject({
        active: false,
        prohibit_login: true,
        is_admin: false,
      });
      await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE user_id=${id}`;
      await reconcile.reconcile(id);
      expect(await access.readAccount(forgeUsername(id))).toMatchObject({
        active: false,
        prohibit_login: true,
        is_admin: false,
      });
      wiredKabiro = await kabiroProcess(undefined, {
        KABIRO_FORGEJO_API_URL: apiURL,
        KABIRO_FORGEJO_PUBLIC_URL: origin,
        KABIRO_FORGEJO_OWNER: repository.owner,
        KABIRO_FORGEJO_ADMIN_TOKEN: token,
      });
      await wiredKabiro.start();
      let reloads = 0;
      const wiring = {
        kabiroURL: wiredKabiro.base,
        forgeURL: origin,
        discoveryURL: `http://host.docker.internal:${new URL(wiredKabiro.base).port}/api/auth/.well-known/openid-configuration`,
        email: `owned-${wiredKabiro.id}@kabiro.local`,
        password: "owned-process-password-not-a-secret",
        signingKey: "owned-process-auth-secret-not-a-production-credential",
        execute: (args: string[]) => command(["docker", "exec", container, "forgejo", ...args]),
        installLogout: () =>
          installForgeBrowserLogout({
            kabiroURL: fixtureValue(wiredKabiro, "wiredKabiro").base,
            execute: (args) => command(["docker", "exec", container, ...args]),
            copy: (source, destination) =>
              command(["docker", "cp", source, `${container}:${destination}`]),
          }),
        reload: async () => {
          reloads++;
          await command(["docker", "restart", container]);
          await eventually(
            () => fetch(`${origin}/api/healthz`).catch(() => undefined),
            (r) => r?.ok === true,
            "Owned Forge reload unavailable",
            30_000,
          );
        },
      };
      const identity = await ensureLocalForgeIdentity(wiring);
      expect(reloads).toBe(1);
      expect(
        await ensureLocalForgeIdentity({ ...wiring, retainedSourceID: identity.sourceID }),
      ).toEqual(identity);
      expect(reloads).toBe(1);
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(wiring.kabiroURL);
      await page.evaluate(
        async ({ kabiroURL, email, password }) => {
          const response = await fetch(`${kabiroURL}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
          });
          if (!response.ok) throw new Error("Owned login failed");
        },
        { kabiroURL: wiring.kabiroURL, email: wiring.email, password: wiring.password },
      );
      await page.goto(`${origin}/user/oauth2/Kabiro`);
      await page.waitForURL((url) => url.origin === origin && url.pathname === "/", {
        timeout: 15_000,
      });
      const nativeUsername = forgeUsername("01994a7d-0000-7000-8000-000000000001");
      expect((await page.locator("body").textContent()) ?? "").toContain(nativeUsername);
      const callbackResult = Promise.withResolvers<URL>();
      helperListener = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          callbackResult.resolve(new URL(request.url));
          return new Response("Owned helper callback", {
            headers: { "content-type": "text/html" },
          });
        },
      });
      const helperCallback = `http://127.0.0.1:${helperListener.port}/`;
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const authorization = new URL(`${origin}/login/oauth/authorize`);
      for (const [key, value] of Object.entries({
        client_id: "a4792ccc-144e-407e-86c9-5e7d8d9c3269",
        redirect_uri: helperCallback,
        response_type: "code",
        state: "owned-helper-state",
        code_challenge_method: "S256",
        code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
      }))
        authorization.searchParams.set(key, value);
      const callbackTimeout = setTimeout(
        () => callbackResult.reject(new Error("Native helper callback missing")),
        10_000,
      );
      await page.goto(authorization.href);
      await page.locator("#authorize-app").click();
      const helperResult = await callbackResult.promise;
      clearTimeout(callbackTimeout);
      expect(helperResult.searchParams.get("state")).toBe("owned-helper-state");
      const exchange = await fetch(`${origin}/login/oauth/access_token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "a4792ccc-144e-407e-86c9-5e7d8d9c3269",
          grant_type: "authorization_code",
          redirect_uri: helperCallback,
          code: helperResult.searchParams.get("code") ?? "",
          code_verifier: verifier,
        }),
      });
      expect(exchange.status).toBe(200);
      const helperToken = z
        .object({ access_token: z.string() })
        .parse(await exchange.json()).access_token;
      const nativeAuth = {
        authorization: `Basic ${Buffer.from(`${nativeUsername}:${helperToken}`).toString("base64")}`,
      };
      expect((await fetch(`${apiURL}user`, { headers: nativeAuth })).status).toBe(200);
      await page.goto(`${origin}/user/login`);
      expect(
        await page.evaluate(async () => new URL((await fetch("/user/settings")).url).pathname),
      ).toBe("/user/settings");
      // Leave the native page before logout to avoid its logout SSE navigation.
      const logoutPage = await page.goto(`${origin}/assets/kabiro-sign-out.html`);
      expect(logoutPage?.status()).toBe(200);
      await page.waitForURL(wiring.kabiroURL, { timeout: 10_000 });
      await page.goto(`${origin}/user/login`);
      const nativeSession = await page.evaluate(async () => {
        const response = await fetch("/user/settings", { redirect: "follow" });
        return new URL(response.url).pathname;
      });
      expect(nativeSession).toBe("/user/login");
      await page.screenshot({ path: ".kabiro/screenshots/forge-access-signed-out.png" });
      expect((await fetch(`${apiURL}user`, { headers: nativeAuth })).status).toBe(200);
      await access.repositoryGrant(
        repository.owner,
        repository.name,
        "01994a7d-0000-7000-8000-000000000001",
        true,
      );
      checkout = await mkdtemp(join(tmpdir(), "kabiro-owned-native-git-"));
      async function git(args: string[]) {
        if (!checkout) throw new Error("Owned checkout is unavailable");
        const child = Bun.spawn(["git", ...args], {
          cwd: checkout,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.extraHeader",
            GIT_CONFIG_VALUE_0: nativeAuth.authorization.replace("Basic ", "Authorization: Basic "),
          },
          stdout: "ignore",
          stderr: "ignore",
        });
        return child.exited;
      }
      const gitCommit = (msg: string) =>
        git([
          "-c",
          "user.name=Owned developer",
          "-c",
          "user.email=owned@kabiro.invalid",
          "commit",
          "--allow-empty",
          "-m",
          msg,
        ]);
      expect(
        await git(["clone", `${origin}/${repository.owner}/${repository.name}.git`, "."]),
      ).toBe(0);
      expect(await gitCommit("Owned human edit")).toBe(0);
      expect(await git(["push", "origin", "HEAD:main"])).not.toBe(0);
      await access.protectBranch({
        owner: repository.owner,
        repository: repository.name,
        branch,
        writers: [nativeUsername],
        merger: repository.owner,
      });
      expect(await git(["push", "origin", `HEAD:${branch}`])).toBe(0);
      await access.protectBranch({
        owner: repository.owner,
        repository: repository.name,
        branch,
        writers: [],
        merger: repository.owner,
      });
      expect(await gitCommit("Owned fenced edit")).toBe(0);
      expect(await git(["push", "origin", `HEAD:${branch}`])).not.toBe(0);
      await access.ensureAccount({
        userID: "01994a7d-0000-7000-8000-000000000001",
        sourceID,
        email: wiring.email,
        name: "Owned system manager",
        enabled: false,
        suspended: true,
      });
      expect(await git(["ls-remote", "origin"])).not.toBe(0);
      const wiredDatabase = wiredKabiro.connect();
      try {
        expect(
          await wiredDatabase.client`SELECT key FROM kabiro.installation_setting WHERE key='forge_connection' AND state='ready'`,
        ).toHaveLength(1);
        expect(await wiredDatabase.client`SELECT "clientId" FROM auth."oauthClient"`).toHaveLength(
          1,
        );
        expect(await access.readAccount(nativeUsername)).toBeDefined();
      } finally {
        await wiredDatabase.client.end();
      }
    } finally {
      await browser?.close();
      await helperListener?.stop(true);
      if (checkout) await rm(checkout, { recursive: true, force: true });
      await wiredKabiro?.dispose();
      await discovery?.stop(true);
      if (created) {
        const owner = await command([
          "docker",
          "inspect",
          "--format",
          '{{index .Config.Labels "kabiro.owned-access"}}',
          container,
        ]);
        expect(owner).toBe(id);
        await command(["docker", "rm", "--force", "--volumes", container]);
      }
      await database.client.end();
      await proc.dispose();
    }
  }, 90_000);
});

describe("Forge setup branch protection and account reconciliation", () => {
  test(
    "Change branch reconciliation persists exact text writers before confirming Forge protection",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const owner = "kabiro";
        let expectedWriters: readonly string[] = [];
        let protections = 0;
        let loseProtectionResponse = false;
        const forge = makeStubReconciliation(owned.database, {
          protectBranch: async (input) => {
            expect(input.writers).toEqual(expectedWriters);
            expect(input.merger).toBe(owner);
            protections++;
            if (loseProtectionResponse) throw new Error("Owned protection acknowledgement lost");
          },
        });
        for (const writers of [
          [],
          ["developer-two", "developer-one"],
          ["writer'quoted", "writer,comma", 'writer"quoted', "writer\\slash", "writer'quoted"],
        ]) {
          expectedWriters = Object.freeze([...writers]);
          await forge.protectChange(owned.changeID, expectedWriters);
        }
        expect(protections).toBe(3);
        loseProtectionResponse = true;
        await expect(forge.protectChange(owned.changeID, expectedWriters)).rejects.toThrow(
          "acknowledgement lost",
        );
        loseProtectionResponse = false;
        await forge.protectChange(owned.changeID, expectedWriters);
        expect(protections).toBe(5);
      }),
    30_000,
  );

  test(
    "account reconciliation preserves initial import setup's workflow ownership",
    () =>
      withHostFixture(async (owned, database) => {
        await seedForgeConnection(database.client, owned.userID);
        const protections: Array<{ branch: string; protectedFiles?: string }> = [];
        const forge = makeStubReconciliation(database, {
          protectBranch: async (input) => {
            expect(input.writers).toEqual([]);
            protections.push(input);
          },
        });
        await database.client`UPDATE kabiro.project SET repository_url=${`https://example.invalid/kabiro/build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}.git`}
          WHERE id=${owned.projectID}`;
        await forge.reconcile(owned.userID);
        expect(protections.at(-1)?.protectedFiles).toBe(
          ".forgejo/workflows/kabiro-verification.yml",
        );
        await database.client`UPDATE kabiro.project
          SET setup_state = setup_state || jsonb_build_object(
            'repositoryIntent',
            jsonb_build_object(
              'commandID', ${crypto.randomUUID()}::text, 'setupID', ${crypto.randomUUID()}::text,
              'userID', ${owned.userID}::text, 'projectID', id::text, 'name', name, 'slug', slug,
              'kind', 'import', 'sourceURL', 'https://example.invalid/owned/import', 'credentialKey', NULL,
              'fingerprint', ${"a".repeat(64)}::text, 'state', 'committed', 'defaultBranch', default_branch,
              'error', NULL, 'credentialRemovedAt', NULL, 'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
            )
          ) WHERE id=${owned.projectID}`;
        await forge.reconcile(owned.userID);
        expect(protections.at(-1)?.protectedFiles).toBeUndefined();
        const now = new Date().toISOString();
        await database.client`UPDATE kabiro.project
          SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
            id: crypto.randomUUID(),
            state: "ready",
            payload: { task: "configuration", commandId: crypto.randomUUID() },
            result: null,
            error: null,
            createdBy: owned.userID,
            createdAt: now,
            updatedAt: now,
            completedAt: now,
          })}::jsonb) WHERE id=${owned.projectID}`;
        await forge.reconcile(owned.userID);
        expect(protections.at(-1)?.protectedFiles).toBe(
          ".forgejo/workflows/kabiro-verification.yml",
        );
      }),
    30_000,
  );

  test.each(["private", "public"] as const)(
    "account reconciliation grants the configured %s Forge identity but never another host",
    (scope) =>
      withHostFixture(async (owned, database) => {
        const origin = "http://forge.private.test";
        const publicOrigin = "https://git.public.test";
        const repository = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
        const other = crypto.randomUUID();
        await database.client`UPDATE kabiro.project
          SET repository_url=${`${scope === "public" ? publicOrigin : origin}/kabiro/${repository}.git`}
          WHERE id=${owned.projectID}`;
        await seedProjectGraph(database.client, {
          existingUserId: owned.userID,
          projectId: other,
          projectSlug: `foreign-${other}`,
          projectName: "External Project",
          repositoryUrl: `https://foreign.invalid/kabiro/foreign-${other}`,
          membership: { role: "developer", manageProject: false },
        });
        await seedForgeConnection(database.client, owned.userID);
        const grants: Array<{ repository: string; enabled: boolean }> = [];
        const access = makeStubReconciliation(
          database,
          {
            removeAlternativeGrants: async (_userID, allowed) => {
              expect(allowed).toEqual([{ owner: "kabiro", name: repository }]);
            },
            repositoryGrant: async (_owner, name, _userID, enabled) => {
              grants.push({ repository: name, enabled });
            },
          },
          { origin, publicOrigin },
        );
        await access.reconcile(owned.userID);
        expect(grants).toEqual([{ repository, enabled: true }]);
        for (const repositoryURL of [
          `${publicOrigin}/kabiro/wrong-repository.git`,
          `${publicOrigin}/other-owner/${repository}.git`,
          `${publicOrigin}/kabiro/${repository}.git?token=owned-secret`,
          `${publicOrigin}/kabiro/${repository}.git#other`,
          `https://user:owned-secret@git.public.test/kabiro/${repository}.git`,
        ]) {
          await database.client`UPDATE kabiro.project SET repository_url=${repositoryURL} WHERE id=${owned.projectID}`;
          await expect(access.reconcile(owned.userID)).rejects.toThrow("recorded forge identity");
        }
        expect(grants).toEqual([{ repository, enabled: true }]);
      }),
    30_000,
  );

  test.each(["lost-grant", "authority-loss"] as const)(
    "reconciliation retains intent and keeps the account suspended after %s, then observes the exact current permission",
    (failure) =>
      withHostFixture(async (owned, database) => {
        const repository = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
        await database.client`UPDATE kabiro.project SET repository_url=${`https://git.owned.test/kabiro/${repository}.git`} WHERE id=${owned.projectID}`;
        await seedForgeConnection(database.client, owned.userID, {
          discoveryUrl: "https://kabiro.owned.test/oidc",
          redirectUri: "https://git.owned.test/callback",
          sourceId: 7,
        });
        let fail = true;
        let accountCreated = false;
        const enabled: boolean[] = [];
        const grants: boolean[] = [];
        const access = makeStubReconciliation(
          database,
          {
            readAccount: async () =>
              accountCreated
                ? {
                    id: 71,
                    login: forgeUsername(owned.userID),
                    login_name: owned.userID,
                    source_id: 7,
                    active: false,
                    prohibit_login: true,
                    is_admin: false,
                    restricted: true,
                  }
                : undefined,
            ensureAccount: async (input) => {
              enabled.push(input.enabled);
              accountCreated = true;
              return 71;
            },
            repositoryGrant: async (_owner, _repository, userID, desired) => {
              grants.push(desired);
              if (fail) {
                if (failure === "lost-grant") throw new Error("Owned grant acknowledgement lost");
                await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${userID}`;
              }
            },
          },
          { origin: "https://git.owned.test" },
        );
        await expect(access.reconcile(owned.userID)).rejects.toThrow(
          failure === "lost-grant" ? "acknowledgement lost" : "permissions changed",
        );
        expect(enabled).toEqual([false]);
        fail = false;
        await access.reconcile(owned.userID);
        const desired = failure === "lost-grant";
        expect(grants).toEqual([true, desired]);
        expect(enabled).toEqual([false, false, desired]);
      }),
    60_000,
  );
});

describe("Change and source Forge origin admission", () => {
  test(
    "Change admission accepts the configured public Forge behind a private API and rejects foreign repository identities before Forge writes",
    () =>
      withOwnedResource(kabiroProcess, async (proc) => {
        const database = proc.connect();
        const sql = database.client;
        const userID = crypto.randomUUID();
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
          await withEnv(
            {
              KABIRO_FORGEJO_API_URL: "http://forge-control.native.test:3000/api/v1/",
              KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
              KABIRO_FORGEJO_TOKEN: "owned-no-external-forge-token",
              KABIRO_FORGEJO_OWNER: "owned",
            },
            async () => {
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
                const [projectID, ticketID, revisionID] = [
                  crypto.randomUUID(),
                  crypto.randomUUID(),
                  crypto.randomUUID(),
                ];
                await sql.begin(async (tx) => {
                  await seedProjectGraph(tx, {
                    existingUserId: userID,
                    projectId: projectID,
                    projectSlug: `forge-origin-${projectID}`,
                    projectName: "Origin fixture",
                    repositoryUrl: repositoryURL,
                    membership: { role: "developer", manageProject: false },
                    ticket: { id: ticketID, title: "Origin fixture" },
                  });
                  await tx`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
                    VALUES(${revisionID},${ticketID},'requirement',1,${content},${digest},${userID})`;
                  await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now() WHERE id=${ticketID}`;
                });
                const before = forgeCalls;
                const admission = {
                  commandID: crypto.randomUUID(),
                  revisionID,
                  admitBuild: async () => {},
                };
                if (allowed) {
                  const change = await changes.start(ticketID, userID, admission);
                  if (!change) throw Error("Configured Forge origin was not admitted");
                  await eventually(
                    () => changes.get(change.id),
                    (c) => c?.state === "active",
                    "Origin fixture branch reconciliation did not finish",
                  );
                  expect(forgeCalls).toBeGreaterThan(before);
                } else {
                  await expect(changes.start(ticketID, userID, admission)).rejects.toThrow();
                  expect(forgeCalls).toBe(before);
                  expect(
                    await sql`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`,
                  ).toHaveLength(0);
                }
              }
            },
          );
        } finally {
          await sql.end({ timeout: 1 });
        }
      }),
    60_000,
  );

  test("Project public Forge source is admitted and read through its private API without runtime or inference", () =>
    withOwnedResource(kabiroProcess, async (host) => {
      const database = host.connect();
      const sql = database.client;
      const [userID, projectID] = [crypto.randomUUID(), crypto.randomUUID()];
      const registrationSlug = `public-${projectID}`;
      const revision = "a".repeat(40);
      const publicURL = "https://git.owned-source.invalid";
      const calls: string[] = [];
      let knowledge: ReturnType<typeof createKnowledgeController> | undefined;
      try {
        await withMockHttpServer(
          (request) => {
            expect(request.method).toBe("GET");
            expect(request.headers.get("authorization")).toBe("Bearer owned-source-reader-token");
            const url = new URL(request.url);
            calls.push(url.pathname);
            if (url.pathname === `/api/v1/repos/owned/${registrationSlug}`)
              return Response.json({
                name: registrationSlug,
                owner: { login: "owned" },
                default_branch: "main",
              });
            if (
              url.pathname === `/api/v1/repos/owned/${registrationSlug}/branches/main` ||
              url.pathname === "/api/v1/repos/owned/app/branches/main"
            )
              return Response.json({ name: "main", commit: { id: revision } });
            expect(url.pathname).toBe("/api/v1/repos/owned/app/contents/.kabiro/system.json");
            expect(url.searchParams.get("ref")).toBe(revision);
            return Response.json({
              encoding: "base64",
              sha: "b".repeat(40),
              content: Buffer.from(
                JSON.stringify({
                  version: 1,
                  primaryApp: "web",
                  apps: [
                    {
                      id: "web",
                      label: "Owned website",
                      command: ["node", "server.mjs"],
                      port: 4300,
                      healthPath: "/",
                    },
                  ],
                }),
              ).toString("base64"),
            });
          },
          async ({ url: forgeOrigin }) => {
            const apiURL = `${forgeOrigin}/api/v1/`;
            await withEnv(
              {
                KABIRO_FORGEJO_API_URL: apiURL,
                KABIRO_FORGEJO_PUBLIC_URL: publicURL,
                KABIRO_FORGEJO_TOKEN: "owned-source-reader-token",
                KABIRO_FORGEJO_OWNER: "owned",
              },
              async () => {
                await seedProjectGraph(sql, {
                  userId: userID,
                  userName: "Owned source reader",
                  email: `${userID}@kabiro.invalid`,
                  projectId: projectID,
                  projectSlug: `source-${projectID}`,
                  projectName: "Owned source",
                  repositoryUrl: `${publicURL}/owned/app.git`,
                  membership: { role: "product-contributor", manageProject: false },
                });
                const now = new Date().toISOString();
                await sql`UPDATE kabiro.project SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({ id: crypto.randomUUID(), state: "ready", payload: { task: "configuration", commandId: crypto.randomUUID() }, result: null, error: null, createdBy: userID, createdAt: now, updatedAt: now, completedAt: now })}::jsonb) WHERE id=${projectID}`;
                const previews = createProjectAppPreviews(database, () => {
                  throw Error("Source discovery cannot require or commission a Connector");
                });
                expect(await previews(projectID, userID)).toEqual([
                  {
                    projectID,
                    channel: "app",
                    label: "Staging · Owned website",
                    port: 4300,
                    state: "not-started",
                  },
                ]);
                expect(calls).toEqual([
                  "/api/v1/repos/owned/app/branches/main",
                  "/api/v1/repos/owned/app/contents/.kabiro/system.json",
                ]);
                const knowledgeReads: string[] = [];
                knowledge = createKnowledgeController(
                  database,
                  {
                    getDefaultBranch: async (repo) => {
                      expect(repo).toEqual({ owner: "owned", name: "app" });
                      knowledgeReads.push("branch");
                      return { name: "main", headSha: revision };
                    },
                    listFiles: async (repo, ref) => {
                      expect([repo, ref]).toEqual([{ owner: "owned", name: "app" }, revision]);
                      knowledgeReads.push("tree");
                      return [{ path: "README.md", sha: "c".repeat(40), size: 12 }];
                    },
                    getFileInfo: async (repo, path, ref) => {
                      expect([repo, path, ref]).toEqual([
                        { owner: "owned", name: "app" },
                        "README.md",
                        revision,
                      ]);
                      knowledgeReads.push("file");
                      return { sha: "c".repeat(40), content: "Owned source" };
                    },
                  },
                  async () => {
                    throw Error("Source reads cannot commission Wiki inference");
                  },
                );
                expect(await knowledge.documents(projectID)).toMatchObject({
                  commitSha: revision,
                  documents: [{ path: "README.md", title: "README" }],
                });
                expect(await knowledge.document(projectID, "README.md")).toMatchObject({
                  commitSha: revision,
                  body: "Owned source",
                });
                for (const source of [
                  "https://foreign.invalid/owned/app.git",
                  `${publicURL}/foreign/app.git`,
                  `${publicURL}/owned/app.git?ref=other`,
                  `${publicURL}/owned/app.git#source`,
                  `${publicURL}/owned/app.git/`,
                ]) {
                  await sql`UPDATE kabiro.project SET repository_url=${source} WHERE id=${projectID}`;
                  await expect(previews(projectID, userID)).rejects.toThrow(
                    "configured Kabiro Forgejo",
                  );
                  await expect(knowledge.documents(projectID)).rejects.toThrow(
                    "configured Kabiro Forgejo",
                  );
                }
                expect(calls).toHaveLength(2);
                expect(knowledgeReads).toEqual(["branch", "tree", "branch", "file"]);
                const administrator = crypto.randomUUID();
                await sql`INSERT INTO auth."user"(id,name,email) VALUES(${administrator},'Owned registration authority',${`${administrator}@kabiro.invalid`})`;
                await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${administrator}`;
                let registrations = 0;
                const registrationForge = createForgejoClient({
                  apiURL,
                  token: "owned-source-reader-token",
                });
                const projects = createProjectService({
                  database,
                  localRepositoryOrigin: forgeOrigin,
                  publicRepositoryOrigin: publicURL,
                  forgeOwner: "owned",
                  readDefaultBranch: async (repo) =>
                    (await registrationForge.getDefaultBranch(repo)).name,
                  onRegistered: async () => void registrations++,
                });
                const registration = {
                  name: "Owned public source",
                  slug: registrationSlug,
                  repositoryUrl: `${publicURL}/owned/${registrationSlug}.git`,
                  defaultBranch: "main",
                  actorTemplatePath: ".kabiro/actor-template.json",
                };
                await expect(projects.register(userID, registration)).rejects.toMatchObject({
                  code: "forbidden",
                });
                expect([registrations, calls.length]).toEqual([0, 2]);
                expect(await projects.register(administrator, registration)).toMatchObject({
                  repositoryUrl: registration.repositoryUrl,
                });
                expect(registrations).toBe(1);
                expect(calls.slice(2)).toEqual([
                  `/api/v1/repos/owned/${registrationSlug}`,
                  `/api/v1/repos/owned/${registrationSlug}/branches/main`,
                ]);
                await expect(
                  projects.register(administrator, {
                    ...registration,
                    slug: `foreign-${projectID}`,
                    repositoryUrl: "https://foreign.invalid/owned/registered.git",
                  }),
                ).rejects.toMatchObject({ code: "invalid" });
                expect([registrations, calls.length]).toEqual([1, 4]);
                expect(
                  await sql`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${projectID}`,
                ).toHaveLength(0);
                expect(
                  await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${projectID}`,
                ).toHaveLength(0);
                expect(
                  await sql`SELECT id FROM kabiro.project WHERE id=${projectID} AND staging_preview IS NOT NULL`,
                ).toHaveLength(0);
              },
            );
          },
        );
      } finally {
        await knowledge?.close();
        await sql.end({ timeout: 0 });
      }
    }));
});
