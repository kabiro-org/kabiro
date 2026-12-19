import { describe, expect, test } from "bun:test";
import { requirePublishedRuntimeArtifacts } from "../../scripts/kabiro/artifacts";
import { withOwnedResource, withTempDir } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  serverCall,
  callKabiroFunction,
  decodeKabiroResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

describe("Bootstrap and native Bun host", () => {
  test("compiled public Bootstrap is narrowly anonymous, strips native tokens, and is separate from HTTP readiness", () =>
    withOwnedResource(kabiroProcess, async (owned) => {
      const database = owned.connect();
      try {
        await owned.start();
        const signedOut = await serverCall(
          callKabiroFunction(owned.base, "getBootstrap", undefined),
        );
        expect(signedOut.session).toBeNull();
        expect(signedOut.identity).toEqual({ companySignIn: false, sessionDays: 7 });
        expect(
          await serverCall(callKabiroFunction(owned.base, "getBootstrap", undefined)),
        ).toMatchObject({
          session: null,
        });
        const forged = await fetch(
          await kabiroFunctionRequest(owned.base, "getBootstrap", {
            pathname: {
              user: { id: "forged-admin", name: "Forged", email: "forged@fixture.test" },
              systemManager: true,
            },
          }),
        );
        expect(await decodeKabiroResponse(forged)).toMatchObject({
          ok: false,
          status: 400,
        });
        expect(
          await decodeKabiroResponse(
            await fetch(await kabiroFunctionRequest(owned.base, "getModelAvailability", undefined)),
          ),
        ).toMatchObject({ ok: false, status: 401 });
        expect(
          await decodeKabiroResponse(
            await fetch(await kabiroFunctionRequest(owned.base, "getAccounts", undefined)),
          ),
        ).toMatchObject({ ok: false, status: 401 });
        expect(
          (
            await fetch(
              await kabiroFunctionRequest(owned.base, "getBootstrap", undefined, {
                origin: "https://foreign.invalid",
              }),
            )
          ).status,
        ).toBe(403);
        const cookie = await owned.signIn();
        const signedIn = await serverCall(
          callKabiroFunction(owned.base, "getBootstrap", undefined, { cookie }),
        );
        expect(signedIn.session?.systemManager).toBe(true);
        expect(Object.keys(signedIn.session ?? {}).sort()).toEqual(["systemManager", "user"]);
        const [native] = await database.client<
          { token: string }[]
        >`SELECT token FROM auth.session LIMIT 1`;
        if (!native) throw new Error("Owned authenticated session missing");
        expect(JSON.stringify(signedIn)).not.toContain(native.token);
        const readiness = await fetch(`${owned.base}/health/ready`);
        expect(readiness.headers.get("x-open-kabiro")).toBe("ready");
        expect(readiness.headers.get("cache-control")).toBe("no-store");
        expect(Object.keys(await readiness.json()).sort()).toEqual(["ready"]);
        expect((await fetch(`${owned.base}/health/ready`, { method: "POST" })).status).toBe(405);
        expect((await fetch(`${owned.base}/api/session`, { headers: { cookie } })).status).toBe(
          404,
        );
      } finally {
        await database.client.end();
      }
    }));

  test(
    "the native Bun host serves Start documents without caching and shuts down its lifecycle cleanly",
    () =>
      withOwnedResource(kabiroProcess, async (fixture) => {
        const child = await fixture.start();
        const page = `${fixture.base}/projects/${crypto.randomUUID()}/tickets/${crypto.randomUUID()}`;
        const headers = { accept: "text/html" };
        const response = await fetch(page, { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(response.headers.get("x-accel-buffering")).toBe("no");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        const html = await response.text();
        expect(html).toContain("Kabiro");
        expect(html).toContain('id="email"');
        expect(html).not.toContain('role="alert"');
        const cookie = await fixture.signIn();
        const authedResponse = await fetch(page, { headers: { ...headers, cookie } });
        expect(authedResponse.status).toBe(200);
        expect(authedResponse.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(authedResponse.headers.get("x-accel-buffering")).toBe("no");
        const authedHtml = await authedResponse.text();
        expect(authedHtml).toContain("Kabiro");
        expect(authedHtml).not.toContain('id="email"');
        expect(authedHtml).not.toContain('role="alert"');
        const head = await fetch(page, { method: "HEAD", headers });
        expect(head.status).toBe(200);
        expect(await head.text()).toBe("");
        for (const path of ["/server/entry.js", "/.vite/manifest.json", "/assets/missing.js"]) {
          expect((await fetch(`${fixture.base}${path}`, { headers })).status).toBe(404);
        }
        expect((await fetch(`${fixture.base}/api/missing`, { headers })).status).toBe(401);
        for (const kind of ["inputs", "monitoring"]) {
          const hook = await fetch(
            `${fixture.base}/hooks/${kind}/${crypto.randomUUID()}/${"x".repeat(43)}`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "Owned unknown webhook" }),
            },
          );
          // This is the capability-bound webhook response, not the page fallback
          // or the central-session API gate. An unknown hook admits no work.
          expect(hook.status).toBe(404);
          expect(hook.headers.get("cache-control")).toBe("no-store");
          expect(hook.headers.get("referrer-policy")).toBe("no-referrer");
        }
        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
      }),
    60_000,
  );

  test("requirePublishedRuntimeArtifacts rejects an uninitialized state directory", () =>
    withTempDir("kabiro-artifacts-", async (dir) => {
      await expect(requirePublishedRuntimeArtifacts(dir)).rejects.toThrow("runtime-artifacts.json");
    }));
});
