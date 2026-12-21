import { describe, expect, test } from "bun:test";
import { ownProfileInput } from "./contracts";
import { createRuntimeAccess } from "./runtime";

const USER_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

describe("access profile and runtime grant lifecycle", () => {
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
    const req = (tok: string) =>
      new Request("https://runtime.test/api/session", {
        headers: { cookie: `kabiro_runtime_access=${tok}` },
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
    expect(await access.authorize(req(cookieTok), ATTEMPT_ID, "app")).toBe(cookieTok);

    nowMs += 30_000;
    expect(access.has(cookieTok)).toBe(false);
    await expect(access.user(cookieTok)).rejects.toThrow("Runtime access revoked");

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
});
