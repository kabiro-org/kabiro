import { expect, test } from "bun:test";
import { uid, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { callRpc, decodeRpcResponse, rpcRequest, unwrapRpc } from "../fixtures/rpc";

test(
  "Bootstrap, SPA shell headers, readiness separation, and SIGTERM shutdown",
  () =>
    withOwnedResource(kabiroProcess, async (owned) => {
      const database = owned.connect();
      try {
        const child = await owned.start();
        const signedOut = await unwrapRpc(callRpc(owned.base, "getBootstrap", undefined));
        expect([signedOut.session, signedOut.identity]).toEqual([
          null,
          { companySignIn: false, sessionDays: 7 },
        ]);
        expect(
          await decodeRpcResponse(
            await fetch(
              rpcRequest(owned.base, "getBootstrap", {
                pathname: { forged: true },
              }),
            ),
          ),
        ).toMatchObject({ ok: false, status: 400 });
        expect(
          await decodeRpcResponse(await fetch(rpcRequest(owned.base, "getAccounts", undefined))),
        ).toMatchObject({ ok: false, status: 401 });
        expect(
          (
            await fetch(
              rpcRequest(owned.base, "getBootstrap", undefined, {
                origin: "https://foreign.invalid",
              }),
            )
          ).status,
        ).toBe(403);

        const cookie = await owned.signIn();
        const signedIn = await unwrapRpc(
          callRpc(owned.base, "getBootstrap", undefined, { cookie }),
        );
        expect(signedIn.session?.systemManager).toBe(true);
        const [native] = await database.client<
          { token: string }[]
        >`SELECT token FROM auth.session LIMIT 1`;
        if (!native) throw new Error("Owned session missing");
        expect(JSON.stringify(signedIn)).not.toContain(native.token);

        const readiness = await fetch(`${owned.base}/health/ready`);
        expect([
          readiness.headers.get("x-open-kabiro"),
          readiness.headers.get("cache-control"),
          Object.keys(await readiness.json()),
        ]).toEqual(["ready", "no-store", ["ready"]]);
        expect((await fetch(`${owned.base}/health/ready`, { method: "POST" })).status).toBe(405);
        expect((await fetch(`${owned.base}/api/session`, { headers: { cookie } })).status).toBe(
          404,
        );

        // SPA shell documents are uncached, block internal asset paths, and reject unknown webhooks.
        const page = `${owned.base}/projects/${uid()}/tickets/${uid()}`;
        const headers = { accept: "text/html" };
        const res = await fetch(page, { headers });
        expect([
          res.status,
          res.headers.get("cache-control"),
          res.headers.get("x-content-type-options"),
        ]).toEqual([200, "no-store, no-transform", "nosniff"]);
        expect(await res.text()).toContain('<div id="root"></div>');
        for (const path of ["/.vite/manifest.json", "/assets/missing.js"])
          expect((await fetch(`${owned.base}${path}`, { headers })).status).toBe(404);
        expect((await fetch(`${owned.base}/api/missing`, { headers })).status).toBe(401);
        const hook = await fetch(`${owned.base}/hooks/inputs/${uid()}/${"x".repeat(43)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Unknown" }),
        });
        expect([hook.status, hook.headers.get("cache-control")]).toEqual([404, "no-store"]);

        child.kill("SIGTERM");
        expect(await child.exited).toBe(0);
      } finally {
        await database.client.end();
      }
    }),
  60_000,
);
