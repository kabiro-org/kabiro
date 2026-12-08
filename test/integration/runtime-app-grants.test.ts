import { expect, test } from "bun:test";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { fixture } from "../fixtures/change-agent-turns";
import { fixtureValue } from "../fixtures/value";

test("App grants bind the exact declared App and expire obsolete path cookies on redemption", async () => {
  const owned = await fixture();
  const sessionID = crypto.randomUUID();
  const revoked: string[] = [];
  const access = createRuntimeAccess(owned.database, (token) => revoked.push(token));
  try {
    await owned.database.client`INSERT INTO auth.session(id,token,user_id,expires_at)
      VALUES(${sessionID},${crypto.randomUUID()},${owned.userID},now()+interval '1 hour')`;
    const grant = {
      attemptID: owned.attemptID,
      channel: "app" as const,
      userID: owned.userID,
      sessionID,
      expires: Date.now() + 60_000,
      mode: "embedded" as const,
      appChannel: "app-forms",
    };
    await expect(access.issue({ ...grant, userID: crypto.randomUUID() })).rejects.toMatchObject({
      code: "forbidden",
    });
    for (const method of ["identity-test", "sso", "password"] as const) {
      await owned.database.client`UPDATE auth.session SET login_method=${method},
        authenticated_at=now()-interval '25 hours',
        expires_at=CASE WHEN ${method === "password"} THEN now()-interval '1 second' ELSE now()+interval '1 hour' END
        WHERE id=${sessionID}`;
      await expect(access.issue(grant)).rejects.toMatchObject({ code: "forbidden" });
    }
    await owned.database.client`UPDATE auth.session SET login_method='sso',
      authenticated_at=now(),expires_at=now()+interval '1 hour' WHERE id=${sessionID}`;
    const ssoGrant = await access.issue(grant);
    access.revoke(ssoGrant);
    // Password sessions keep their normal expiry policy, not the SSO freshness window.
    await owned.database.client`UPDATE auth.session SET login_method='password',
      authenticated_at=now()-interval '25 hours' WHERE id=${sessionID}`;
    const token = await access.issue(grant);
    const origin = appRuntimeOrigin("https://kabiro.example", owned.attemptID, "app-forms");
    const destination = new URL(
      `${origin}/runtime/${owned.attemptID}/preview/app-forms/?kabiro-grant=${token}`,
    );
    expect(
      await access.redeem(new URL(destination), owned.attemptID, "app", "/", "app"),
    ).toBeUndefined();
    expect(access.has(token)).toBe(true);
    const response = fixtureValue(
      await access.redeem(destination, owned.attemptID, "app", "/", "app-forms"),
      "redeemed App response",
    );
    expect(response.status).toBe(302);
    const cookies = response.headers.getSetCookie();
    expect(cookies[0]).toContain("Path=/; HttpOnly; SameSite=None; Secure; Partitioned");
    expect(cookies.filter((cookie) => cookie.includes("Max-Age=0"))).toHaveLength(2);
    expect(
      cookies
        .slice(1)
        .every((cookie) => cookie.startsWith("kabiro_runtime_access=; Path=/runtime/")),
    ).toBe(true);
    expect(response.headers.get("location")).not.toContain("kabiro-grant");
    expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/");
    expect(access.has(token)).toBe(false);
    const cookie = fixtureValue(cookies.at(0), "App credential cookie").split(";")[0] ?? "";
    expect(cookie).not.toBe("");
    const request = new Request(`${origin}/api/session`, { headers: { cookie } });
    const admitted = fixtureValue(
      await access.authorize(request, owned.attemptID, "app", "app-forms"),
      "App access token",
    );
    expect(await access.authorize(request, owned.attemptID, "app", "app")).toBeUndefined();
    expect(await access.authorize(request, owned.attemptID, "app", "app-other")).toBeUndefined();
    expect(await access.authorize(request, owned.attemptID, "ide")).toBeUndefined();
    const nestedToken = await access.issue(grant);
    const nested = fixtureValue(
      await access.redeem(
        new URL(
          `${origin}/runtime/${owned.attemptID}/preview/app-forms/drafts/owned?revision=1&route=%2Fforms%2F&kabiro-grant=${nestedToken}`,
        ),
        owned.attemptID,
        "app",
        "/",
        "app-forms",
      ),
      "nested App response",
    );
    const nestedLocation = new URL(nested.headers.get("location") ?? "");
    expect(nestedLocation.pathname).toBe("/drafts/owned");
    expect(nestedLocation.searchParams.get("revision")).toBe("1");
    expect(nestedLocation.searchParams.get("route")).toBe("/forms/");
    await owned.database.client`DELETE FROM auth.session WHERE id=${sessionID}`;
    expect(await access.authorize(request, owned.attemptID, "app", "app-forms")).toBeUndefined();
    expect(revoked).toContain(admitted);
  } finally {
    await owned.dispose();
  }
});
