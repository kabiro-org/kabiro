import { expect, test } from "bun:test";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { createDeveloperIDEAccess, developerIDEPath } from "./developer-ide-access";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { developerIDEOrigin } from "./developer-ide-origin";

function editorAccessStub() {
  const credentials = new Map<string, { id: string; value: string }>();
  let sessionActive = true;
  let queries = 0;
  const execute = (query: string, values: unknown[]) => {
    queries++;
    const key = String(values[0]);
    if (query.startsWith('insert into "auth"."verification"')) {
      credentials.set(String(values[1]), { id: key, value: String(values[2]) });
      return [];
    }
    if (query.startsWith('select "value" from "auth"."verification"')) {
      const row = credentials.get(key);
      return row ? [[row.value]] : [];
    }
    if (query.startsWith('delete from "auth"."verification"') && query.includes('"identifier" =')) {
      const row = credentials.get(key);
      credentials.delete(key);
      return row ? [[row.id]] : [];
    }
    if (query.startsWith('delete from "auth"."verification"') && query.includes("like")) {
      const prefix = String(values[0]).replace(/%$/, "");
      for (const k of [...credentials.keys()]) {
        if (k.startsWith(prefix)) credentials.delete(k);
      }
      return [];
    }
    if (query.includes('"auth"."session"')) {
      return sessionActive ? [["session-1"]] : [];
    }
    if (query.includes('"auth"."verification"')) return [];
    return [["user-1"]];
  };
  const client = {
    unsafe(query: string, values: unknown[] = []) {
      const rows = Promise.resolve(execute(query, values));
      return Object.assign(rows, { values: () => rows });
    },
    async begin<T>(run: (sql: typeof client) => Promise<T>): Promise<T> {
      return run(client);
    },
  } as unknown as ReturnType<typeof createDatabase>["client"];
  return {
    database: { client, db: drizzleTransaction(client) } as ReturnType<typeof createDatabase>,
    queries: () => queries,
    resetQueries() {
      queries = 0;
    },
    setSessionActive(active: boolean) {
      sessionActive = active;
    },
  };
}

test("editor access caches static asset revalidation within TTL, respects grant.expires, and immediately invalidates on revokeUser/sweep", async () => {
  const userID = "abdabd34-6496-40f1-afbf-86187708037c";
  const sessionID = "session-1";
  const factoryOrigin = "http://127.0.0.1:3000";
  let nowMS = 10_000;
  const editorState = "ready";
  let editorGets = 0;
  const revoked: string[] = [];
  const stub = editorAccessStub();
  const access = createDeveloperIDEAccess(
    stub.database,
    {
      async get() {
        editorGets++;
        return { epoch: 1, state: editorState };
      },
    } as unknown as ReturnType<typeof createDeveloperIDEController>,
    factoryOrigin,
    (token) => revoked.push(token),
    { now: () => nowMS, validationCacheTTLMS: 10_000 },
  );

  const origin = developerIDEOrigin(factoryOrigin, userID, 1);
  const basePath = developerIDEPath(userID, 1);
  const exchange = await access.issue({
    userID,
    sessionID,
    epoch: 1,
    expires: nowMS + 15_000,
    embedded: false,
  });
  const redeemURL = new URL(`${basePath}?kabiro-grant=${exchange}`, origin);
  const redeemed = await access.redeem(redeemURL, userID, 1);
  const cookie = redeemed?.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected redeemed editor cookie");

  // Static assets immediately reuse the fresh validation from redeem() with 0 DB queries.
  stub.resetQueries();
  editorGets = 0;
  const assetReq = (path: string, headers: Record<string, string> = {}) =>
    new Request(new URL(`${basePath}${path}`, origin), { headers: { cookie, ...headers } });

  expect(await access.authorize(assetReq("bundle.0123abcd.js"), userID, 1)).toBeDefined();
  expect(await access.authorize(assetReq("main.deadbeef.css"), userID, 1)).toBeDefined();
  expect(await access.authorize(assetReq("fonts/codicon.woff2"), userID, 1)).toBeDefined();
  expect(stub.queries()).toBe(0);
  expect(editorGets).toBe(0);

  // Wrong origin or wrong user/epoch is still rejected even when cached!
  expect(
    await access.authorize(
      new Request(new URL(`${basePath}bundle.0123abcd.js`, "https://foreign.invalid"), {
        headers: { cookie },
      }),
      userID,
      1,
    ),
  ).toBeUndefined();
  expect(revoked).toHaveLength(1);

  // Re-issue and redeem a fresh token for remaining checks.
  const exchange2 = await access.issue({
    userID,
    sessionID,
    epoch: 1,
    expires: nowMS + 15_000,
    embedded: false,
  });
  const redeemed2 = await access.redeem(
    new URL(`${basePath}?kabiro-grant=${exchange2}`, origin),
    userID,
    1,
  );
  const cookie2 = redeemed2?.headers.get("set-cookie")?.split(";")[0];
  if (!cookie2) throw new Error("Expected second editor cookie");
  const req2 = (path: string, init?: RequestInit) =>
    new Request(new URL(`${basePath}${path}`, origin), {
      ...init,
      headers: { cookie: cookie2, ...(init?.headers as Record<string, string> | undefined) },
    });

  // Document navigation and __factory routes always revalidate live against DB.
  stub.resetQueries();
  editorGets = 0;
  expect(await access.authorize(req2(""), userID, 1)).toBeDefined();
  expect(stub.queries()).toBeGreaterThan(0);
  expect(editorGets).toBe(1);

  stub.resetQueries();
  editorGets = 0;
  expect(
    await access.authorize(
      req2("__factory/workspaces/1/source/read.js", { method: "POST" }),
      userID,
      1,
    ),
  ).toBeDefined();
  expect(stub.queries()).toBeGreaterThan(0);
  expect(editorGets).toBe(1);

  // Static asset hits cache within 10s TTL, then revalidates once TTL expires.
  stub.resetQueries();
  editorGets = 0;
  nowMS += 9_999;
  expect(await access.authorize(req2("chunk.abcdef12.js"), userID, 1)).toBeDefined();
  expect(stub.queries()).toBe(0);
  expect(editorGets).toBe(0);

  nowMS += 1; // 10,000ms elapsed -> cache expired, remaining grant lifetime is 5,000ms
  expect(await access.authorize(req2("chunk.abcdef12.js"), userID, 1)).toBeDefined();
  expect(stub.queries()).toBeGreaterThan(0);
  expect(editorGets).toBe(1);

  // Cache never extends past grant.expires (expires at nowMS + 5_000, less than 10_000 TTL).
  stub.resetQueries();
  editorGets = 0;
  nowMS += 4_999;
  expect(await access.authorize(req2("chunk.abcdef12.js"), userID, 1)).toBeDefined();
  expect(stub.queries()).toBe(0);
  nowMS += 1; // now at exact grant.expires
  expect(await access.authorize(req2("chunk.abcdef12.js"), userID, 1)).toBeUndefined();

  // revokeUser() immediately denies subsequent static asset requests.
  const exchange3 = await access.issue({
    userID,
    sessionID,
    epoch: 1,
    expires: nowMS + 60_000,
    embedded: false,
  });
  const redeemed3 = await access.redeem(
    new URL(`${basePath}?kabiro-grant=${exchange3}`, origin),
    userID,
    1,
  );
  const cookie3 = redeemed3?.headers.get("set-cookie")?.split(";")[0];
  if (!cookie3) throw new Error("Expected third editor cookie");
  await access.revokeUser(userID);
  expect(
    await access.authorize(
      new Request(new URL(`${basePath}bundle.0123abcd.js`, origin), {
        headers: { cookie: cookie3 },
      }),
      userID,
      1,
    ),
  ).toBeUndefined();

  // sweep() immediately invalidates cached validations when session is deleted.
  const exchange4 = await access.issue({
    userID,
    sessionID,
    epoch: 1,
    expires: nowMS + 60_000,
    embedded: false,
  });
  const redeemed4 = await access.redeem(
    new URL(`${basePath}?kabiro-grant=${exchange4}`, origin),
    userID,
    1,
  );
  const cookie4 = redeemed4?.headers.get("set-cookie")?.split(";")[0];
  if (!cookie4) throw new Error("Expected fourth editor cookie");
  stub.setSessionActive(false);
  await access.sweep();
  expect(
    await access.authorize(
      new Request(new URL(`${basePath}bundle.0123abcd.js`, origin), {
        headers: { cookie: cookie4 },
      }),
      userID,
      1,
    ),
  ).toBeUndefined();
});
