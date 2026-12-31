import { describe, expect, test } from "bun:test";
import { createAgentService } from "../../agents/agent/service";
import { ownProfileInput } from "./contracts";
import { createRuntimeAccess } from "./runtime";
import { createUserSSHKeys } from "./ssh-keys";

const USER_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

describe("access profile and runtime grant lifecycle", () => {
  test.each(["product-contributor", "developer"] as const)(
    "only Developers can stop an active Coding Agent (%s)",
    async (role) => {
      let selects = 0;
      const database = {
        db: {
          select: () => {
            const rows = [
              {
                accountID: USER_A,
                projectID: PROJECT_ID,
                disabledAt: null,
                administratorSince: null,
                role,
                manageProject: false,
              },
            ];
            selects++;
            const query = { from: () => query, leftJoin: () => query, where: async () => rows };
            return query;
          },
        },
      };
      const stopped: unknown[][] = [];
      const service = createAgentService({
        database: database as never,
        controller: {
          stop: async (...args: unknown[]) => {
            stopped.push(args);
            return {};
          },
        } as never,
      });
      if (role === "product-contributor")
        await expect(service.stop(USER_A, ATTEMPT_ID)).rejects.toMatchObject({ code: "forbidden" });
      else await service.stop(USER_A, ATTEMPT_ID);
      expect(selects).toBe(1);
      expect(stopped).toEqual(role === "developer" ? [[ATTEMPT_ID, true]] : []);
    },
  );
  test.each([true, false])(
    "SSH deletion notifies only after an owned key was deleted (%s)",
    async (exists) => {
      let committed = false;
      const removed: string[] = [];
      const keys = createUserSSHKeys(
        {
          db: {
            delete: () => ({
              where: () => ({
                returning: async () => {
                  committed = true;
                  return exists ? [{ id: "key" }] : [];
                },
              }),
            }),
          },
        } as never,
        {
          onKeyRemoved: (key) => {
            expect(committed).toBe(true);
            removed.push(key);
          },
        },
      );
      if (exists) await expect(keys.remove(USER_A, "key")).resolves.toEqual({ removed: true });
      else await expect(keys.remove(USER_A, "key")).rejects.toMatchObject({ code: "not-found" });
      expect(removed).toEqual(exists ? ["key"] : []);
    },
  );
  test.each([false, true])(
    "SSH key revocation also reaches redeemed grants (%s)",
    async (redeem) => {
      const revoked: string[] = [];
      const access = createRuntimeAccess({} as never, (token) => {
        if (typeof token === "string") revoked.push(token);
      });
      const issue = (sshKeyID: string) =>
        access.issue({
          attemptID: ATTEMPT_ID,
          channel: "ide",
          userID: USER_A,
          sshKeyID,
          ownerToken: "ssh-gateway",
          authorizedProjectID: PROJECT_ID,
          expires: Date.now() + 60_000,
          mode: "top-level",
        });
      let token = await issue("deleted-key");
      const retained = await issue("retained-key");
      if (redeem) {
        const response = await access.redeem(
          new URL(`https://runtime.test/?kabiro-grant=${token}`),
          ATTEMPT_ID,
          "ide",
          "/",
        );
        token =
          response?.headers.get("set-cookie")?.match(/kabiro_runtime_access=([^;]+)/)?.[1] ?? "";
        expect(token).not.toBe("");
      }
      access.revokeSSHKey("deleted-key");
      expect(access.has(token)).toBe(false);
      expect(revoked).toContain(token);
      expect(access.has(retained)).toBe(true);
    },
  );
  test("ownProfileInput rejects unsafe/oversized avatars and empty names", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(ownProfileInput.parse({ name: "  Ada  ", image: png })).toEqual({
      name: "Ada",
      image: png,
    });
    for (const bad of [
      { name: "   ", image: null },
      { name: "Ada", image: "data:image/svg+xml;base64,PHN2Zz4=" },
      { name: "Ada", image: "https://evil.example/a.png" },
      { name: "Ada", image: `data:image/png;base64,${"A".repeat(190_000)}` },
    ])
      expect(() => ownProfileInput.parse(bad)).toThrow();
  });

  test("runtimeAccess enforces scope, single-use redemption, expiry, and instant revocations", async () => {
    let nowMs = 10_000;
    const access = createRuntimeAccess({} as never, () => {}, {
      now: () => nowMs,
      cookieTtlMs: 30_000,
    });
    const req = (tok: string, name = "kabiro_runtime_access") =>
      new Request("https://runtime.test/api/session", {
        headers: { cookie: `${name}=${tok}` },
      });
    const issue = (sid: string, expires = nowMs + 60_000) =>
      access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        sessionID: sid,
        authorizedProjectID: PROJECT_ID,
        expires,
        mode: "embedded",
      });

    const t1 = await issue("s1");
    expect(await access.authorize(req(t1), ATTEMPT_ID, "app")).toBe(t1);
    expect(await access.user(t1)).toBe(USER_A);
    expect(access.has(`${t1}x`)).toBe(false);
    expect(await access.authorize(req(t1), ATTEMPT_ID, "ide")).toBeUndefined();

    const redeemed = await access.redeem(
      new URL(`https://runtime.test/?kabiro-grant=${encodeURIComponent(t1)}`),
      ATTEMPT_ID,
      "app",
      "/",
    );
    const cookieTok =
      (redeemed?.headers.get("set-cookie") ?? "").match(/kabiro_runtime_access=([^;]+)/)?.[1] ?? "";
    expect([redeemed?.status, access.has(t1), Boolean(cookieTok)]).toEqual([302, false, true]);
    expect(redeemed?.headers.get("set-cookie")).toStartWith("__Host-kabiro_runtime_access=");
    expect(await access.authorize(req(cookieTok), ATTEMPT_ID, "app")).toBeUndefined();
    expect(
      await access.authorize(req(cookieTok, "__Host-kabiro_runtime_access"), ATTEMPT_ID, "app"),
    ).toBe(cookieTok);

    nowMs += 30_000;
    expect(access.has(cookieTok)).toBe(false);
    await expect(access.user(cookieTok)).rejects.toThrow("Runtime access revoked");

    // Session expiry bounds redeemed cookie TTL even when cookieTtlMs is longer.
    const sessionDeadline = nowMs + 5_000;
    const boundedBootstrap = await access.issue({
      attemptID: ATTEMPT_ID,
      channel: "app",
      userID: USER_A,
      sessionID: "s-bounded",
      sessionExpiresAtMs: sessionDeadline,
      authorizedProjectID: PROJECT_ID,
      expires: nowMs + 60_000,
      mode: "top-level",
    });
    const boundedRes = await access.redeem(
      new URL(`https://runtime.test/?kabiro-grant=${encodeURIComponent(boundedBootstrap)}`),
      ATTEMPT_ID,
      "app",
      "/",
    );
    const boundedCookie =
      (boundedRes?.headers.get("set-cookie") ?? "").match(/kabiro_runtime_access=([^;]+)/)?.[1] ??
      "";
    expect(boundedRes?.headers.get("set-cookie")).toContain("Max-Age=5");
    expect(access.get(boundedCookie)?.expires).toBe(sessionDeadline);
    nowMs = sessionDeadline;
    expect(access.has(boundedCookie)).toBe(false);

    // Active expiry timer proactively revokes grants without any client traffic.
    const proactivelyRevoked: string[] = [];
    const liveAccess = createRuntimeAccess({} as never, (match) => {
      if (typeof match === "string") proactivelyRevoked.push(match);
    });
    const shortToken = await liveAccess.issue({
      attemptID: ATTEMPT_ID,
      channel: "ide",
      userID: USER_A,
      sessionID: "s-live",
      authorizedProjectID: PROJECT_ID,
      expires: Date.now() + 25,
      mode: "top-level",
    });
    await Bun.sleep(60);
    expect(proactivelyRevoked).toContain(shortToken);
    expect(liveAccess.has(shortToken)).toBe(false);

    for (const fn of [
      () => access.revokeMember(PROJECT_ID, USER_A),
      () => access.revokeUser(USER_A),
      (t: string) => access.revoke(t),
      () => access.revokeAll(),
    ]) {
      const tok = await issue("s");
      await fn(tok);
      expect(access.has(tok)).toBe(false);
    }
    await expect(issue("s", nowMs)).rejects.toThrow("Runtime access required");
    await expect(
      access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        authorizedProjectID: PROJECT_ID,
        expires: nowMs + 60_000,
        mode: "embedded",
      }),
    ).rejects.toThrow("Runtime access required");
  });
  test.each([
    ["https:", "/", "__Host-kabiro_runtime_access"],
    ["http:", "/", "kabiro_runtime_access"],
    ["https:", `/runtime/${ATTEMPT_ID}/app/`, "kabiro_runtime_access"],
  ])("runtime cookie name and session TTL (%s %s)", async (protocol, path, name) => {
    let nowMs = 10_000;
    const access = createRuntimeAccess({} as never, () => {}, { now: () => nowMs });
    const grant = await access.issue({
      attemptID: ATTEMPT_ID,
      channel: "app",
      userID: USER_A,
      sessionID: "session",
      authorizedProjectID: PROJECT_ID,
      expires: nowMs + 60_000,
      mode: "top-level",
    });
    const response = await access.redeem(
      new URL(`${protocol}//runtime.test/?kabiro-grant=${grant}`),
      ATTEMPT_ID,
      "app",
      path ?? "/",
    );
    const cookie = response?.headers.getSetCookie()[0] ?? "";
    expect(cookie).toStartWith(`${name}=`);
    expect(cookie).toContain("Max-Age=900");
    expect(cookie).not.toContain("Domain=");
    const pair = cookie.split(";")[0] ?? "";
    const token = pair.slice(pair.indexOf("=") + 1);
    nowMs += 60_000;
    expect(access.has(grant)).toBe(false);
    expect(
      await access.authorize(
        new Request(`${protocol}//runtime.test/`, { headers: { cookie: pair } }),
        ATTEMPT_ID,
        "app",
      ),
    ).toBe(token);
    expect(
      await access.redeem(
        new URL(`${protocol}//runtime.test/?kabiro-grant=${token}`),
        ATTEMPT_ID,
        "app",
        path ?? "/",
      ),
    ).toBeUndefined();
    nowMs += 14 * 60_000;
    expect(access.has(token)).toBe(false);
  });
});
