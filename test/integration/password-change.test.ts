import { describe, expect, test } from "bun:test";
import { hashPassword } from "better-auth/crypto";
import { emergencyAdministratorID, PasswordChangeError } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { kabiroProcess } from "../fixtures/kabiro-process";

const initial = "initial-password-for-owned-test";
const rotated = "rotated-password-for-owned-test";

test("self-service password change rotates the hash, keeps this session, ends the others and never logs passwords", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect(1);
  const previousBase = process.env["KABIRO_BASE_URL"];
  process.env["KABIRO_BASE_URL"] = fixture.base;
  const identity = createKabiroAuth(database);
  const logged: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  for (const level of ["log", "error", "warn"] as const)
    console[level] = (...values: unknown[]) => {
      logged.push(values.map(String).join(" "));
    };
  const login = async (email: string, password: string) => {
    const response = await identity.auth.handler(
      new Request(`${fixture.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: fixture.base, "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      }),
    );
    return {
      status: response.status,
      cookie: response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    };
  };
  const sessionID = async (cookie: string) => {
    const session = await identity.auth.api.getSession({ headers: new Headers({ cookie }) });
    if (!session) throw new Error("Session missing");
    return session.session.id;
  };
  const input = (
    currentPassword: string,
    newPassword = rotated,
    confirmPassword = newPassword,
  ) => ({
    currentPassword,
    newPassword,
    confirmPassword,
  });
  async function refused(
    promise: Promise<unknown>,
    kind: PasswordChangeError["kind"],
    text: RegExp,
  ) {
    const cause = await promise.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(cause).toBeInstanceOf(PasswordChangeError);
    expect((cause as PasswordChangeError).kind).toBe(kind);
    expect((cause as PasswordChangeError).message).toMatch(text);
  }
  try {
    await identity.bootstrap();
    const person = await identity.createManagedUser({
      name: "Owned rotation",
      email: "rotation@password.test",
      password: initial,
    });
    if (!person) throw new Error("Account missing");
    const here = await login(person.email, initial);
    const other = await login(person.email, initial);
    expect([here.status, other.status]).toEqual([200, 200]);
    const current = await sessionID(here.cookie);
    const count = async () =>
      Number(
        (
          await database.client`SELECT count(*)::int AS n FROM auth.session WHERE user_id=${person.id}`
        )[0]?.["n"],
      );
    expect(await count()).toBe(2);

    await refused(
      identity.changePassword(person.id, current, input("wrong-current-password")),
      "wrong-password",
      /current password is incorrect/,
    );
    await refused(
      identity.changePassword(person.id, current, input(initial, "short")),
      "refused",
      /at least 12/,
    );
    await refused(
      identity.changePassword(person.id, current, input(initial, rotated, "another-password-123")),
      "refused",
      /confirmation differ/,
    );
    await refused(
      identity.changePassword(person.id, current, input(initial, initial)),
      "refused",
      /differs from the current/,
    );
    expect(await count()).toBe(2);
    expect((await login(person.email, initial)).status).toBe(200);
    expect(await count()).toBe(3);

    // A session that is not a fresh sign-in cannot rotate a password.
    await database.client`UPDATE auth.session SET authenticated_at=now() - interval '10 minutes' WHERE id=${current}`;
    await refused(
      identity.changePassword(person.id, current, input(initial)),
      "unavailable",
      /Sign in again/,
    );
    await database.client`UPDATE auth.session SET authenticated_at=now() WHERE id=${current}`;
    // Another person's session never authorizes this account.
    await refused(
      identity.changePassword(crypto.randomUUID(), current, input(initial)),
      "unavailable",
      /Sign in again/,
    );

    await database.client`UPDATE auth.session SET
      authenticated_at=date_trunc('second',now())+interval '0.123456 seconds',
      expires_at=date_trunc('second',now())+interval '1 day 0.654321 seconds'
      WHERE id=${current}`;
    const [beforeSession] = await database.client`
      SELECT authenticated_at::text,expires_at::text FROM auth.session WHERE id=${current}`;
    const [beforeCredential] = await database.client`
      SELECT password,updated_at::text FROM auth.account
      WHERE user_id=${person.id} AND provider_id='credential'`;
    await database.client`CREATE FUNCTION kabiro.reject_owned_password_cleanup() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned password cleanup failed'; END $$`;
    await database.client`CREATE TRIGGER reject_owned_password_cleanup BEFORE DELETE ON auth.session
      FOR EACH ROW EXECUTE FUNCTION kabiro.reject_owned_password_cleanup()`;
    await expect(identity.changePassword(person.id, current, input(initial))).rejects.toThrow();
    expect(
      (
        await database.client`SELECT password,updated_at::text FROM auth.account
          WHERE user_id=${person.id} AND provider_id='credential'`
      )[0],
    ).toEqual(beforeCredential);
    expect(await count()).toBe(3);
    await database.client`DROP TRIGGER reject_owned_password_cleanup ON auth.session`;
    await database.client`DROP FUNCTION kabiro.reject_owned_password_cleanup()`;

    await identity.changePassword(person.id, current, input(initial));
    expect(await count()).toBe(1);
    expect(
      (
        await database.client`SELECT authenticated_at::text,expires_at::text FROM auth.session
          WHERE id=${current}`
      )[0],
    ).toEqual(beforeSession);
    expect(await sessionID(here.cookie)).toBe(current);
    expect(
      await identity.auth.api.getSession({ headers: new Headers({ cookie: other.cookie }) }),
    ).toBeNull();
    expect((await login(person.email, initial)).status).toBe(401);
    expect((await login(person.email, rotated)).status).toBe(200);

    // Native Better Auth password routes stay closed.
    for (const path of ["/change-password", "/set-password"]) {
      const response = await identity.auth.handler(
        new Request(`${fixture.base}/api/auth/${path.slice(1)}`, {
          method: "POST",
          headers: {
            origin: fixture.base,
            "content-type": "application/json",
            cookie: here.cookie,
          },
          body: JSON.stringify({ newPassword: "x".repeat(20), currentPassword: rotated }),
        }),
      );
      expect(response.status).toBe(404);
    }

    // Sign-in style lockout: five wrong current passwords stop attempts, even with the right one.
    const fresh = await login(person.email, rotated);
    const freshID = await sessionID(fresh.cookie);
    for (let attempt = 0; attempt < 5; attempt++)
      await refused(
        identity.changePassword(person.id, freshID, input("wrong-current-password")),
        "wrong-password",
        /incorrect/,
      );
    await refused(
      identity.changePassword(person.id, freshID, input(rotated, "unused-new-password-1")),
      "locked",
      /Too many incorrect.*minute/,
    );
    expect((await login(person.email, rotated)).status).toBe(200);

    // Accounts without a Kabiro password, and non-password sessions, never see this flow.
    const [singleSignOn] = await database.client<{ id: string }[]>`
      INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${crypto.randomUUID()},'Owned SSO','sso@password.test',true) RETURNING id`;
    if (!singleSignOn) throw new Error("SSO account missing");
    await database.client`INSERT INTO kabiro.account_access(user_id) VALUES(${singleSignOn.id}) ON CONFLICT DO NOTHING`;
    const ssoSession = crypto.randomUUID();
    await database.client`INSERT INTO auth.session(id,expires_at,token,user_id,login_method)
      VALUES(${ssoSession},now()+interval '1 day',${crypto.randomUUID()},${singleSignOn.id},'sso')`;
    await refused(
      identity.changePassword(singleSignOn.id, ssoSession, input("anything-at-all")),
      "refused",
      /company sign-in/,
    );
    const other2 = await identity.createManagedUser({
      name: "Owned SSO session",
      email: "sso2@password.test",
      password: initial,
    });
    if (!other2) throw new Error("Account missing");
    const methodSession = crypto.randomUUID();
    await database.client`INSERT INTO auth.session(id,expires_at,token,user_id,login_method)
      VALUES(${methodSession},now()+interval '1 day',${crypto.randomUUID()},${other2.id},'sso')`;
    await refused(
      identity.changePassword(other2.id, methodSession, input(initial)),
      "refused",
      /company sign-in/,
    );

    expect(logged.join("\n")).not.toContain(initial);
    expect(logged.join("\n")).not.toContain(rotated);
  } finally {
    Object.assign(console, originals);
    if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previousBase;
    await database.client.end({ timeout: 2 });
    await fixture.dispose();
  }
}, 60_000);

test("managed account creation is atomic and Kabiro session reads recheck account status and administrator grants", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect(1);
  const previousBase = process.env["KABIRO_BASE_URL"];
  process.env["KABIRO_BASE_URL"] = fixture.base;
  const identity = createKabiroAuth(database);
  const nativeGetSession = identity.auth.api.getSession;
  const input = {
    name: "Owned 'account' 東京",
    email: "Atomic@password.test",
    password: initial,
  };
  try {
    await identity.bootstrap();
    await identity.bootstrap();
    expect(
      await database.client`SELECT user_id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`,
    ).toHaveLength(1);
    await database.client`CREATE FUNCTION kabiro.reject_owned_account_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned credential insert failed'; END $$`;
    await database.client`CREATE TRIGGER reject_owned_account_insert BEFORE INSERT ON auth.account
      FOR EACH ROW EXECUTE FUNCTION kabiro.reject_owned_account_insert()`;
    await expect(identity.createManagedUser(input)).rejects.toMatchObject({ code: "P0001" });
    expect(
      await database.client`SELECT id FROM auth."user" WHERE email=${input.email.toLowerCase()}`,
    ).toHaveLength(0);
    await database.client`DROP TRIGGER reject_owned_account_insert ON auth.account`;
    await database.client`DROP FUNCTION kabiro.reject_owned_account_insert()`;

    const person = await identity.createManagedUser(input);
    if (!person) throw new Error("Owned account creation was not confirmed");
    expect(person).toEqual({
      id: expect.any(String),
      name: input.name,
      email: input.email.toLowerCase(),
    });
    await expect(identity.createManagedUser(input)).rejects.toMatchObject({ code: "23505" });
    expect(
      await database.client`SELECT id FROM auth."user" WHERE email=${person.email}`,
    ).toHaveLength(1);
    expect(
      (
        await database.client`SELECT account_id,provider_id FROM auth.account WHERE user_id=${person.id}`
      ).map((row) => ({ account_id: row["account_id"], provider_id: row["provider_id"] })),
    ).toEqual([expect.objectContaining({ account_id: person.id, provider_id: "credential" })]);
    const response = await identity.auth.handler(
      new Request(`${fixture.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: fixture.base, "content-type": "application/json" },
        body: JSON.stringify({ email: person.email, password: initial }),
      }),
    );
    expect(response.status).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const request = new Request(fixture.base, { headers: { cookie } });
    expect(await identity.session(request)).toMatchObject({ systemManager: false });
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${person.id}`;
    expect(await identity.session(request)).toMatchObject({ systemManager: true });
    await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${person.id}`;
    expect(await identity.session(request)).toMatchObject({ systemManager: false });

    const observed = await nativeGetSession({ headers: request.headers });
    if (!observed) throw new Error("Owned native session missing");
    // Even a previously observed native session must be checked against current account status.
    Object.assign(identity.auth.api, { getSession: async () => observed });
    await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${person.id}`;
    expect(await identity.session(request)).toBeNull();
    await database.client`UPDATE kabiro.account_access SET disabled_at=NULL,directory_disabled_at=now()
      WHERE user_id=${person.id}`;
    expect(await identity.session(request)).toBeNull();
    await database.client`UPDATE kabiro.account_access SET directory_disabled_at=NULL
      WHERE user_id=${person.id}`;
    expect(await identity.session(request)).toMatchObject({ systemManager: false });
  } finally {
    Object.assign(identity.auth.api, { getSession: nativeGetSession });
    if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previousBase;
    await database.client.end({ timeout: 2 });
    await fixture.dispose();
  }
}, 60_000);

describe("administrator password rotation", () => {
  test("a configured administrator password replaces the retained development password", async () => {
    const development = "kabiro-local-password";
    const chosen = "a-chosen-administrator-password";
    const fixture = await kabiroProcess();
    const database = fixture.connect();
    const previousBase = process.env["KABIRO_BASE_URL"];
    const previousEmail = process.env["KABIRO_ADMIN_EMAIL"];
    const previous = process.env["KABIRO_ADMIN_PASSWORD"];
    let email = "";
    const signIn = async (auth: ReturnType<typeof createKabiroAuth>, password: string) =>
      (
        await auth.auth.handler(
          new Request(`${fixture.base}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { origin: fixture.base, "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
          }),
        )
      ).status;
    try {
      await fixture.start();
      process.env["KABIRO_BASE_URL"] = fixture.base;
      const [administrator] = await database.client<{ email: string }[]>`
        SELECT email FROM auth."user" WHERE id = ${emergencyAdministratorID}`;
      email = administrator?.email ?? "";
      process.env["KABIRO_ADMIN_EMAIL"] = email;
      await database.client`UPDATE auth.account SET password = ${await hashPassword(development)}
        WHERE provider_id = 'credential' AND user_id = ${emergencyAdministratorID}`;
      process.env["KABIRO_ADMIN_PASSWORD"] = development;
      const initial = createKabiroAuth(database);
      await initial.bootstrap();
      expect(await signIn(initial, development)).toBe(200);
      process.env["KABIRO_ADMIN_PASSWORD"] = chosen;
      const configured = createKabiroAuth(database);
      await configured.bootstrap();
      expect(await signIn(configured, chosen)).toBe(200);
      expect(await signIn(configured, development)).not.toBe(200);
    } finally {
      if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
      else process.env["KABIRO_BASE_URL"] = previousBase;
      if (previous === undefined) delete process.env["KABIRO_ADMIN_PASSWORD"];
      else process.env["KABIRO_ADMIN_PASSWORD"] = previous;
      if (previousEmail === undefined) delete process.env["KABIRO_ADMIN_EMAIL"];
      else process.env["KABIRO_ADMIN_EMAIL"] = previousEmail;
      await database.client.end({ timeout: 2 });
      await fixture.dispose();
    }
  }, 120_000);
});
