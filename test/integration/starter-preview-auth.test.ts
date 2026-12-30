import { expect, test } from "bun:test";
import { chromium, expect as visible } from "@playwright/test";
import { appRuntimeHeaders } from "../../apps/kabiro/src/coding/runtime/app-headers";
import { scopeAppCookies } from "../../apps/kabiro/src/coding/runtime/hub";
import { uid, withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { starterApplication } from "../fixtures/starter";

test(
  "Starter production uses native Server Functions behind the scoped App proxy and isolates its session",
  () =>
    withOwnedResource(starterApplication, async (starter) => {
      const number = await withMockHttpServer(
        () => new Response(),
        ({ server }) => server.port,
      );
      const id = uid();
      const host = `${id.replaceAll("-", "")}-app.runtime.localhost:3000`;
      const prefix = `/runtime/${id}/preview/app`;
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        await starter.command(["npm", "run", "db:migrate"]);
        await starter.command(["npm", "run", "build"]);
        const sessionPath = await starter.sessionPath();
        starter.spawn(["node", ".output/server/index.mjs"], {
          BETTER_AUTH_URL: `http://localhost:${number}`,
          PORT: String(number),
          NODE_ENV: "production",
        });
        const nativeOrigin = `http://127.0.0.1:${number}`;
        const sessionRead = (hdrs: Record<string, string>) =>
          fetch(
            `${nativeOrigin}${sessionPath}?args=${encodeURIComponent(JSON.stringify([{ method: "POST", context: {} }]))}`,
            { method: "POST", headers: hdrs, redirect: "manual" },
          );
        await eventually(
          () => fetch(`${nativeOrigin}/health`).catch(() => null),
          (v) => v?.ok === true,
          "Starter unavailable",
        );
        const headers = {
          "x-forwarded-host": host,
          "x-forwarded-proto": "http",
          "x-forwarded-prefix": prefix,
          origin: `http://${host}`,
        };
        const html = await fetch(`${nativeOrigin}/`, { headers }).then((r) => r.text());
        expect(html).toContain(`<base href="${prefix}/">`);
        expect(html).toContain(`src="${prefix}/assets/`);

        const signup = await fetch(`${nativeOrigin}/api/auth/sign-up/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headers,
            "x-forwarded-for": "192.0.2.11",
          },
          body: JSON.stringify({ name: "App user", email: `${id}@starter.test`, password: uid() }),
        });
        expect(signup.status).toBe(200);
        const cookies = signup.headers.getSetCookie();
        expect(cookies.some((c) => c.includes(`Path=${prefix}/`))).toBe(true);
        const cookie = cookies.map((v) => v.split(";")[0]).join("; ");
        expect((await sessionRead({ origin: "https://foreign.example", cookie })).status).toBe(403);
        const session = await sessionRead({ ...headers, cookie });
        expect([session.status, session.headers.get("cache-control")]).toEqual([
          200,
          "no-store, no-transform",
        ]);
        expect(await session.json()).toMatchObject({ result: { name: "App user" } });

        const assetPaths: string[] = [];
        await withMockHttpServer(
          async (request) => {
            const url = new URL(request.url);
            if (
              ["127.0.0.1", "localhost"].includes(url.hostname) &&
              url.pathname === "/kabiro-shell"
            )
              return new Response(
                `<iframe title="Starter preview" width="100%" height="680" src="http://${id.replaceAll("-", "")}-app.runtime.localhost:${url.port}${prefix}/"></iframe>`,
                { headers: { "content-type": "text/html" } },
              );
            assetPaths.push(url.pathname);
            if (!url.pathname.startsWith(`${prefix}/`))
              return new Response("Unscoped", { status: 404 });
            const path = url.pathname.slice(prefix.length) + url.search;
            const res = await fetch(`${nativeOrigin}${path}`, {
              method: request.method,
              headers: appRuntimeHeaders(request, path),
              ...(request.body && { body: request.body }),
              redirect: "manual",
            });
            return scopeAppCookies(res, prefix);
          },
          async ({ server: proxy }) => {
            browser = await chromium.launch({
              headless: true,
              ...(globalThis.process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] && {
                executablePath: globalThis.process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"],
              }),
            });
            const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
            const errors: string[] = [];
            page.on("pageerror", (err) => errors.push(err.message));
            const fillSignup = async (
              scope: typeof page | ReturnType<typeof page.frameLocator>,
              name: string,
            ) => {
              await scope.getByRole("button", { name: "Sign in", exact: true }).click();
              await scope.getByRole("button", { name: "Create an account", exact: true }).click();
              await scope.getByLabel("Name", { exact: true }).fill(name);
              await scope.getByLabel("Email", { exact: true }).fill(`${uid()}@starter.test`);
              await scope.getByLabel("Password", { exact: true }).fill(uid());
              await scope.getByRole("button", { name: "Create account", exact: true }).click();
            };
            await page.goto(`http://127.0.0.1:${proxy.port}/kabiro-shell`);
            const app = page.frameLocator('iframe[title="Starter preview"]');
            // Open canvas immediately shows seeded Team Hub directory without a login wall.
            await visible(app.getByRole("heading", { name: "Team Hub" })).toBeVisible({
              timeout: 5000,
            });
            await visible(app.getByText("Engineering Handbook")).toBeVisible({ timeout: 5000 });
            await fillSignup(app, "Embedded app user");
            await visible(
              app.getByRole("button", { name: "Add resource", exact: true }),
            ).toBeVisible({ timeout: 5000 });
            await page.reload();
            await visible(
              app.getByRole("button", { name: "Add resource", exact: true }),
            ).toBeVisible();
            await app.getByRole("button", { name: "Sign out", exact: true }).click();
            await visible(app.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
            expect(errors).toEqual([]);
            expect(assetPaths.filter((p) => !p.startsWith(`${prefix}/`))).toEqual([]);
          },
        );
      } finally {
        await browser?.close();
      }
    }),
  60_000,
);
