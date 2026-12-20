import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chromium, expect as visible } from "@playwright/test";
import { appRuntimeHeaders, scopeAppCookies } from "../../apps/kabiro/src/coding/runtime/hub";
import { uid, withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { starterApplication } from "../fixtures/starter";

const ClientSocket = WebSocket as typeof WebSocket & {
  new (url: string, protocols: string[], options: Bun.WebSocketOptions): WebSocket;
};

const reserveLoopbackPort = () =>
  withMockHttpServer(
    () => new Response(),
    ({ server }) => server.port,
  );

test.each(["development", "production"] as const)(
  "Starter %s uses native Server Functions behind the scoped App proxy and retains only its own session",
  (mode) =>
    withOwnedResource(starterApplication, async (starter) => {
      const number = await reserveLoopbackPort();
      const id = uid();
      const host = `${id.replaceAll("-", "")}-app.runtime.localhost:3000`;
      const [prefix, otherPrefix] = [`/runtime/${id}/preview/app`, `/runtime/${id}/app`];
      const releaseRequests: (() => void)[] = [];
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        await starter.command(["npm", "run", "db:migrate"]);
        let sessionPath = "";
        if (mode === "production") {
          await starter.command(["npm", "run", "build"]);
          sessionPath = await starter.sessionPath();
        }
        starter.spawn(["node", mode === "production" ? ".output/server/index.mjs" : "src/dev.ts"], {
          BETTER_AUTH_URL: `http://localhost:${number}`,
          PORT: String(number),
          NODE_ENV: mode,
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
        if (mode === "development") {
          const source = await fetch(`${nativeOrigin}/src/server-functions/session.ts`).then((r) =>
            r.text(),
          );
          const fnId = source.match(/createClientRpc\("([^"]+)"\)/)?.[1];
          expect(fnId, source).toBeDefined();
          sessionPath = `/_server/data/${fnId}`;
        }
        const headers = {
          "x-forwarded-host": host,
          "x-forwarded-proto": "http",
          "x-forwarded-prefix": prefix,
          origin: `http://${host}`,
        };
        expect((await fetch(`${nativeOrigin}/`)).status).toBe(200);
        const postSignup = (hdrs: Record<string, string>, name: string, email: string) =>
          fetch(`${nativeOrigin}/api/auth/sign-up/email`, {
            method: "POST",
            headers: { "content-type": "application/json", ...hdrs },
            body: JSON.stringify({ name, email, password: uid() }),
          });
        const nativeSignup = await postSignup(
          { origin: nativeOrigin, "x-forwarded-for": "192.0.2.10" },
          "Native member",
          `native-${id}@starter.test`,
        );
        expect(nativeSignup.status).toBe(200);
        const nativeCookie = nativeSignup.headers
          .getSetCookie()
          .map((v) => v.split(";")[0])
          .join("; ");
        expect((await sessionRead({ origin: nativeOrigin, cookie: nativeCookie })).status).toBe(
          200,
        );
        expect((await fetch(`${nativeOrigin}/api/session`)).status).toBe(404);
        for (const origin of [
          "https://foreign.example",
          `http://127.0.0.1:${number === 4300 ? 4301 : 4300}`,
        ]) {
          expect(
            (
              await postSignup(
                { origin, "x-forwarded-for": "192.0.2.12" },
                "Rejected",
                `${uid()}@starter.test`,
              )
            ).status,
          ).toBe(403);
          expect((await sessionRead({ origin, cookie: nativeCookie })).status).toBe(403);
        }

        const html = await fetch(`${nativeOrigin}/`, { headers }).then((r) => r.text());
        expect(html).toContain(`<base href="${prefix}/">`);
        if (mode === "development") {
          expect(html).toContain(`${prefix}/@id/virtual:tanstack-start-dev-client-entry`);
          const wsToken = (
            await fetch(`${nativeOrigin}/@vite/client`, { headers }).then((r) => r.text())
          ).match(/const wsToken = "([A-Za-z0-9_-]+)"/)?.[1];
          expect(wsToken).toBeDefined();
          const sock = new ClientSocket(
            `ws://127.0.0.1:${number}/?token=${wsToken}`,
            ["vite-hmr"],
            { headers },
          );
          try {
            const connected = new Promise<string>((ok, err) => {
              sock.onmessage = (e) => ok(String(e.data));
              sock.onerror = () => err(new Error("Scoped HMR failed"));
            });
            expect(await Promise.race([connected, Bun.sleep(3000).then(() => "timed out")])).toBe(
              '{"type":"connected"}',
            );
          } finally {
            sock.close();
          }
        } else {
          expect(html).not.toContain("@vite/client");
          expect(html).toContain(`src="${prefix}/assets/`);
        }

        const signup = await postSignup(
          { ...headers, "x-forwarded-for": "192.0.2.11" },
          "App user",
          `${id}@starter.test`,
        );
        expect(signup.status).toBe(200);
        const cookies = signup.headers.getSetCookie();
        expect(cookies.some((c) => c.includes(`Path=${prefix}/`))).toBe(true);
        const session = await sessionRead({
          ...headers,
          cookie: cookies.map((v) => v.split(";")[0]).join("; "),
        });
        expect([
          session.status,
          session.headers.get("cache-control"),
          session.headers.get("x-accel-buffering"),
        ]).toEqual([200, "no-store, no-transform", "no"]);
        expect(await session.json()).toMatchObject({ result: { name: "App user" } });
        expect(await (await sessionRead(headers)).json()).toMatchObject({ result: null });

        const assetPaths: string[] = [];
        await withMockHttpServer(
          async (request) => {
            const url = new URL(request.url);
            if (
              ["127.0.0.1", "localhost"].includes(url.hostname) &&
              url.pathname === "/kabiro-shell"
            )
              return new Response(
                `<h1>Kabiro shell</h1><iframe title="Starter preview" width="100%" height="680" src="http://${id.replaceAll("-", "")}-app.runtime.localhost:${url.port}${prefix}/"></iframe>`,
                { headers: { "content-type": "text/html" } },
              );
            assetPaths.push(url.pathname);
            const mount = [prefix, otherPrefix].find((p) => url.pathname.startsWith(`${p}/`));
            if (!mount) return new Response("Unscoped", { status: 404 });
            const path = url.pathname.slice(mount.length) + url.search;
            const res = await fetch(`${nativeOrigin}${path}`, {
              method: request.method,
              headers: appRuntimeHeaders(request, path),
              ...(request.body && { body: request.body }),
              redirect: "manual",
            });
            return scopeAppCookies(res, mount);
          },
          async ({ server: proxy }) => {
            browser = await chromium.launch({
              headless: true,
              ...(globalThis.process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] && {
                executablePath: globalThis.process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"],
              }),
            });
            const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
            const [pageRequests, errors] = [[] as string[], [] as string[]];
            page.on("request", (req) => pageRequests.push(new URL(req.url()).pathname));
            page.on("pageerror", (err) => errors.push(err.message));
            page.on("response", (res) => {
              if (
                res.status() >= 400 &&
                !(res.status() === 404 && new URL(res.url()).pathname === `${prefix}/missing`)
              )
                errors.push(`HTTP ${res.status()} ${res.url()}`);
            });

            if (mode === "development") {
              const directPage = await browser.newPage();
              let directHMR = false;
              directPage.on("websocket", (s) =>
                s.on("framereceived", ({ payload }) => {
                  if (String(payload) === '{"type":"connected"}') directHMR = true;
                }),
              );
              await directPage.goto(`${nativeOrigin}/`);
              await visible.poll(() => directHMR, { timeout: 5000 }).toBe(true);
              await directPage.close();
            }

            type Scope = typeof page | ReturnType<typeof page.frameLocator>;
            const fillSignup = async (
              scope: Scope,
              name: string,
              email = `${uid()}@starter.test`,
              password = uid(),
              submit = true,
            ) => {
              await scope.getByRole("button", { name: "Create an account", exact: true }).click();
              await scope.getByLabel("Name", { exact: true }).fill(name);
              await scope.getByLabel("Email", { exact: true }).fill(email);
              await scope.getByLabel("Password", { exact: true }).fill(password);
              if (submit)
                await scope.getByRole("button", { name: "Create account", exact: true }).click();
            };
            const appURL = `http://${id.replaceAll("-", "")}-app.runtime.localhost:${proxy.port}${prefix}/`;
            await page.goto(appURL);
            if (mode === "development") {
              const other = await browser.newPage();
              await other.goto(appURL.replace(prefix, otherPrefix));
              await fillSignup(other, "Other mount member");
              await visible(other.getByRole("heading", { name: "You're home." })).toBeVisible();
              expect(
                assetPaths.some(
                  (p) =>
                    p.startsWith(`${otherPrefix}/`) &&
                    p.includes(
                      `/kabiro-vite-cache/${createHash("sha256").update(otherPrefix).digest("hex")}/`,
                    ),
                ),
              ).toBe(true);
              await other.close();
              await starter.command(["npm", "run", "build"]);
              const source = await (await fetch(`${nativeOrigin}/src/web.tsx`, { headers })).text();
              const check = Bun.spawn(["node", "--input-type=module", "--check"], {
                stdin: "pipe",
                stdout: "ignore",
                stderr: "pipe",
              });
              check.stdin.write(source);
              check.stdin.end();
              await new Response(check.stderr).text();
              expect(await check.exited).toBe(0);
            }

            const navigateHome = async () => {
              expect((await page.goto(`${appURL}missing`))?.status()).toBe(404);
              await visible(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
              await visible(page.getByRole("link", { name: "Go home" })).toHaveAttribute(
                "href",
                `${prefix}/`,
              );
              await page.evaluate(() => {
                document.documentElement.dataset["navigationProof"] = "same-document";
              });
              await page.getByRole("link", { name: "Go home" }).click();
              expect(
                await page.evaluate(() => document.documentElement.dataset["navigationProof"]),
              ).toBe("same-document");
            };

            const [directEmail, directPassword] = [`${uid()}@starter.test`, uid()];
            await fillSignup(page, "Browser app user", directEmail, directPassword, false);
            const signupGate = Promise.withResolvers<void>();
            releaseRequests.push(signupGate.resolve);
            let signups = 0;
            await page.route("**/api/auth/sign-up/email", async (route) => {
              signups++;
              await signupGate.promise;
              await route.continue();
            });
            await page.locator("form").evaluate((el) => {
              (el as HTMLFormElement).requestSubmit();
              (el as HTMLFormElement).requestSubmit();
            });
            await visible(page.getByRole("button", { name: "Please wait…" })).toBeDisabled();
            await visible(page.getByLabel("Email", { exact: true })).toBeDisabled();
            await visible.poll(() => signups).toBe(1);
            signupGate.resolve();
            await visible(page.getByRole("heading", { name: "You're home." })).toBeVisible();
            if (mode === "development")
              expect(
                pageRequests.some(
                  (p) =>
                    p.startsWith(`${prefix}/`) &&
                    p.includes(
                      `/kabiro-vite-cache/${createHash("sha256").update(prefix).digest("hex")}/`,
                    ),
                ),
              ).toBe(true);
            expect(signups).toBe(1);
            await page.unroute("**/api/auth/sign-up/email");

            const signoutGate = Promise.withResolvers<void>();
            releaseRequests.push(signoutGate.resolve);
            let signouts = 0;
            await page.route("**/api/auth/sign-out", async (route) => {
              signouts++;
              await signoutGate.promise;
              await route.continue();
            });
            await page.getByRole("button", { name: "Sign out", exact: true }).evaluate((el) => {
              (el as HTMLButtonElement).click();
              (el as HTMLButtonElement).click();
            });
            await visible(page.getByRole("button", { name: "Signing out…" })).toBeDisabled();
            await visible.poll(() => signouts).toBe(1);
            signoutGate.resolve();
            await visible(
              page.getByRole("heading", { name: "Welcome back", exact: true }),
            ).toBeVisible();
            expect(signouts).toBe(1);
            await page.unroute("**/api/auth/sign-out");

            await page.getByLabel("Email", { exact: true }).fill(directEmail);
            await page.getByLabel("Password", { exact: true }).fill(directPassword);
            await page.getByRole("button", { name: "Sign in", exact: true }).click();
            await visible(page.getByRole("heading", { name: "You're home." })).toBeVisible();
            await page.reload();
            await visible(page.getByRole("heading", { name: "You're home." })).toBeVisible();
            await page.getByRole("button", { name: "Sign out", exact: true }).click();
            await visible(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
            expect(pageRequests.some((p) => p.startsWith(`${prefix}/_server/`))).toBe(true);
            expect(pageRequests.some((p) => p.endsWith("/api/session"))).toBe(false);

            const paused = Promise.withResolvers<void>();
            releaseRequests.push(paused.resolve);
            await page.route("**/_server/**", async (route) => {
              await paused.promise;
              await route.continue();
            });
            await navigateHome();
            await visible(page.getByRole("status")).toHaveText("Loading…");
            paused.resolve();
            await visible(
              page.getByRole("heading", { name: "Welcome back", exact: true }),
            ).toBeVisible();
            await page.unroute("**/_server/**");

            let authWrites = 0;
            page.on("request", (req) => {
              if (new URL(req.url()).pathname.includes("/api/auth/") && req.method() === "POST")
                authWrites++;
            });
            await page.route("**/_server/**", (route) => route.abort("failed"));
            await navigateHome();
            await visible(
              page.getByRole("heading", { name: "Could not load your session" }),
            ).toBeVisible();
            await page.unroute("**/_server/**");
            await page.getByRole("button", { name: "Try again", exact: true }).click();
            await visible(
              page.getByRole("heading", { name: "Welcome back", exact: true }),
            ).toBeVisible();
            expect(authWrites).toBe(0);

            const beforeSignIn = authWrites;
            await page.route("**/_server/**", (route) => route.abort("failed"));
            await page.getByLabel("Email", { exact: true }).fill(directEmail);
            await page.getByLabel("Password", { exact: true }).fill(directPassword);
            await page.getByRole("button", { name: "Sign in", exact: true }).click();
            await visible(
              page.getByRole("heading", { name: "Could not load your session" }),
            ).toBeVisible();
            expect(authWrites - beforeSignIn).toBe(1);
            await page.unroute("**/_server/**");
            await page.getByRole("button", { name: "Try again", exact: true }).click();
            await visible(page.getByRole("heading", { name: "You're home." })).toBeVisible();
            expect(authWrites - beforeSignIn).toBe(1);

            await page.route("**/api/auth/sign-out", (route) => route.abort("failed"));
            await page.getByRole("button", { name: "Sign out", exact: true }).click();
            await visible(page.getByRole("alert")).toContainText("Could not sign out");
            await visible(page.getByRole("heading", { name: "You're home." })).toBeVisible();
            await page.unroute("**/api/auth/sign-out");
            await page.getByRole("button", { name: "Sign out", exact: true }).click();
            await visible(
              page.getByRole("heading", { name: "Welcome back", exact: true }),
            ).toBeVisible();

            const embeddedContext = await browser.newContext({
              viewport: { width: 1280, height: 800 },
            });
            const embedded = await embeddedContext.newPage();
            await embedded.goto(`http://127.0.0.1:${proxy.port}/kabiro-shell`);
            const app = embedded.frameLocator('iframe[title="Starter preview"]');
            await fillSignup(app, "Embedded app user");
            await visible(app.getByRole("heading", { name: "You're home." })).toBeVisible({
              timeout: 5000,
            });
            await embedded.reload();
            await visible(app.getByRole("heading", { name: "You're home." })).toBeVisible();

            const otherShell = await embeddedContext.newPage();
            await otherShell.goto(`http://localhost:${proxy.port}/kabiro-shell`);
            await visible(
              otherShell
                .frameLocator('iframe[title="Starter preview"]')
                .getByRole("heading", { name: "Welcome back", exact: true }),
            ).toBeVisible();
            await otherShell.close();
            await app.getByRole("button", { name: "Sign out", exact: true }).click();
            await visible(app.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
            await embeddedContext.close();
            expect(errors).toEqual([]);
            expect(
              assetPaths.filter((p) => ![prefix, otherPrefix].some((m) => p.startsWith(`${m}/`))),
            ).toEqual([]);
          },
        );
      } finally {
        for (const release of releaseRequests) release();
        await browser?.close();
      }
    }),
  60_000,
);
