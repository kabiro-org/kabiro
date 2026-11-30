import { expect, test } from "bun:test";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { createRuntimeAccess } from "./runtime";

function runtimeAccessStub(attemptID: string, projectID: string, userID: string) {
  let sessionActive = true;
  let memberActive = true;
  let queries = 0;
  const execute = (query: string) => {
    queries++;
    if (query.includes('"auth"."session"')) {
      return sessionActive ? [["session-1"]] : [];
    }
    if (query.includes('"auth"."user"')) {
      return [[userID]];
    }
    if (query.includes('"kabiro"."runtime_attempt"') && query.includes("left join")) {
      return [[projectID, null, null, null]];
    }
    if (query.includes('"kabiro"."runtime_attempt"')) {
      return [[attemptID]];
    }
    if (query.includes('"kabiro"."account_access"')) {
      return [[null, null]];
    }
    if (query.includes('"kabiro"."administrator"')) {
      return [];
    }
    if (query.includes('"kabiro"."project_membership"')) {
      return memberActive ? [["developer", false]] : [];
    }
    if (query.includes('"kabiro"."project"')) {
      return [[projectID]];
    }
    return [];
  };
  const client = {
    unsafe(query: string) {
      const rows = Promise.resolve(execute(query));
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
    setMemberActive(active: boolean) {
      memberActive = active;
    },
  };
}

test("runtime access caches static asset revalidation within TTL, respects grant.expires, and immediately invalidates on revoke/sweep", async () => {
  const attemptID = "01994a7d-0000-7000-8000-000000000001";
  const projectID = "11111111-1111-4111-8111-111111111111";
  const userID = "22222222-2222-4222-8222-222222222222";
  let nowMS = 50_000;
  const revoked: string[] = [];
  const stub = runtimeAccessStub(attemptID, projectID, userID);
  const access = createRuntimeAccess(stub.database, (token) => revoked.push(token), {
    now: () => nowMS,
    validationCacheTTLMS: 10_000,
  });

  const grant = {
    attemptID,
    channel: "app" as const,
    appChannel: "app",
    userID,
    sessionID: "session-1",
    expires: nowMS + 15_000,
    mode: "embedded" as const,
  };
  const exchange = await access.issue(grant);
  const redeemed = await access.redeem(
    new URL(`https://app.runtime.kabiro.example/?kabiro-grant=${exchange}`),
    attemptID,
    "app",
    "/",
    "app",
  );
  const cookie = redeemed?.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected redeemed runtime cookie");

  const req = (path: string, init?: RequestInit) =>
    new Request(`https://app.runtime.kabiro.example${path}`, {
      ...init,
      headers: { cookie, ...(init?.headers as Record<string, string> | undefined) },
    });

  // Static assets immediately hit cache populated by redeem() with 0 DB queries.
  stub.resetQueries();
  expect(await access.authorize(req("/assets/app.0123abcd.js"), attemptID, "app")).toBeString();
  expect(await access.authorize(req("/assets/app.0123abcd.css"), attemptID, "app")).toBeString();
  expect(await access.authorize(req("/fonts/inter.woff2"), attemptID, "app")).toBeString();
  expect(await access.authorize(req("/logo.svg"), attemptID, "app")).toBeString();
  expect(stub.queries()).toBe(0);

  // Wrong attempt/channel/appChannel is still denied immediately.
  expect(
    await access.authorize(req("/assets/app.0123abcd.js"), "other-attempt", "app"),
  ).toBeUndefined();
  expect(await access.authorize(req("/assets/app.0123abcd.js"), attemptID, "ide")).toBeUndefined();
  expect(
    await access.authorize(req("/assets/app.0123abcd.js"), attemptID, "app", "app-other"),
  ).toBeUndefined();

  // Document navigation and API requests always run live DB validation.
  stub.resetQueries();
  expect(
    await access.authorize(
      req("/", { headers: { "sec-fetch-mode": "navigate" } }),
      attemptID,
      "app",
    ),
  ).toBeString();
  expect(stub.queries()).toBeGreaterThan(0);

  stub.resetQueries();
  expect(await access.authorize(req("/api/session"), attemptID, "app")).toBeString();
  expect(stub.queries()).toBeGreaterThan(0);

  // Cache expires after 10s TTL and revalidates live.
  stub.resetQueries();
  nowMS += 9_999;
  expect(await access.authorize(req("/assets/chunk.js"), attemptID, "app")).toBeString();
  expect(stub.queries()).toBe(0);
  nowMS += 1;
  expect(await access.authorize(req("/assets/chunk.js"), attemptID, "app")).toBeString();
  expect(stub.queries()).toBeGreaterThan(0);

  // Cache never extends beyond grant.expires (nowMS + 5_000 remaining).
  stub.resetQueries();
  nowMS += 4_999;
  expect(await access.authorize(req("/assets/chunk.js"), attemptID, "app")).toBeString();
  expect(stub.queries()).toBe(0);
  nowMS += 1;
  expect(await access.authorize(req("/assets/chunk.js"), attemptID, "app")).toBeUndefined();

  // revokeAttempt() and revokeMember() and sweep() immediately deny subsequent static asset requests.
  for (const action of ["revoke", "revokeAttempt", "revokeMember", "sweep"] as const) {
    stub.setSessionActive(true);
    stub.setMemberActive(true);
    const nextExchange = await access.issue({ ...grant, expires: nowMS + 60_000 });
    const nextRedeemed = await access.redeem(
      new URL(`https://app.runtime.kabiro.example/?kabiro-grant=${nextExchange}`),
      attemptID,
      "app",
      "/",
      "app",
    );
    const nextCookie = nextRedeemed?.headers.get("set-cookie")?.split(";")[0];
    if (!nextCookie) throw new Error(`Missing cookie for ${action}`);
    const accessToken = nextCookie.slice("kabiro_runtime_access=".length);
    if (action === "revoke") access.revoke(accessToken);
    else if (action === "revokeAttempt") access.revokeAttempt(attemptID);
    else if (action === "revokeMember") await access.revokeMember(projectID, userID);
    else {
      stub.setSessionActive(false);
      await access.sweep();
    }
    expect(
      await access.authorize(
        new Request("https://app.runtime.kabiro.example/assets/app.0123abcd.js", {
          headers: { cookie: nextCookie },
        }),
        attemptID,
        "app",
      ),
      action,
    ).toBeUndefined();
  }
});
